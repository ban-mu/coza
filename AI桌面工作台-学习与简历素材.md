# Coast AI 桌面工作台：学习笔记与简历素材

> 用途：一份文档同时解决三件事——把项目链路讲清楚、把 Agent 后台里前端能快速上手的部分拆开讲、把简历里的技术栈与项目六文案定稿。
>
> 代码依据：`coza-desktop`、`coza-gateway`、`coza-server` 当前版本。阅读时以代码为准，本文只做导读。

---

## 1. 项目全貌

### 1.1 三段式架构

| 层 | 项目 | 技术 | 职责 |
| --- | --- | --- | --- |
| 桌面端 | `coza-desktop` | Electron 33 + React 19 + TypeScript + Zustand | 界面、会话状态、SSE 解析、流式渲染、本地文件与持久化 |
| 网关 | `coza-gateway` | Node.js + Express + MySQL | 登录鉴权、模型路由、Key 池、额度与审计、转发 Agent/RAG 请求 |
| 服务端 | `coza-server` | FastAPI + LangChain + SQLAlchemy | Agent 循环、工具调用、SSE 接口、会话/运行持久化、RAG |

### 1.2 请求链路

```text
React 渲染进程
  ├─ Axios  ──> /gateway/api/auth/login          （登录）
  ├─ Axios  ──> /gateway/api/rag/*               （知识库）
  └─ Fetch  ──> /gateway/v1/assistant/stream     （SSE 对话）
                     │
                     ▼
              coza-gateway（requireAuth）
                     │  x-internal-token + x-user-name
                     ▼
              coza-server /api/assistant/stream
                     │
                     ▼
              LangChain stream_agent（RAG + 工具）
                     │
                     ▼
              上游模型（DeepSeek / 通义千问）
```

本地能力走另一条链路：

```text
React → preload（window.coast）→ IPC → Electron 主进程
                                      ├─ 工作区文件树 / 源码读取
                                      ├─ 会话、设置、长期记忆
                                      └─ JWT 的 safeStorage 持久化
```

### 1.3 关键边界

- 桌面端不持有任何厂商 API Key，也不配置 Base URL，所有模型请求统一经网关。
- 渲染进程负责登录请求、JWT 内存持有、SSE 解析、取消/超时/重试。
- 主进程不解析 SSE，也不做登录鉴权；它负责本地文件、会话落盘和凭据持久化。
- 服务端是 Agent 会话与运行状态的唯一事实源；桌面端本地 JSON 只是缓存。
- 知识库的切分、向量化、检索全部在服务端完成。

---

## 2. 一次提问的完整时序

对应代码：`Composer` → `tool/startChat.ts` → `tool/assistantStream.ts` → `main/ipc.ts` → 网关 → 服务端。

1. **输入与快捷指令**
   `startChat.ts` 先解析「读取 xxx」「打开 xxx」这类指令，命中后调用 `window.coast.workspace.readFile`，把文件加入本轮引用，最多 5 个。

2. **准备本地会话**
   没有活动会话时调用 `window.coast.sessions.create()`；随后调用 `window.coast.chat.prepare(payload)`。

3. **主进程组装请求**
   `main/ipc.ts` 的 `chatPrepare` 做四件事：
   - 写入本轮用户消息，首条消息生成会话标题；
   - 过滤历史消息，只保留可展示的 user / 正常完成的 assistant；
   - 读取长期记忆 `memory.md`；
   - 返回 `request`：

   ```ts
   {
     message: composeWithAttachments(question.content, files),
     history: session.messages.slice(0, -1)
       .filter((message) => message.role === 'user' || !message.status || message.status === 'done')
       .map(({ role, content }) => ({ role, content })),
     memory: getMemory(),
     use_rag: settings.useKnowledgeBase
   }
   ```

4. **渲染层发起 SSE 请求**
   `streamAssistant()` 用 `fetch` POST 到 `/gateway/v1/assistant/stream`，请求头带 `accept: text/event-stream` 和 Bearer JWT，`signal` 用于取消。

5. **网关转发**
   `coza-gateway/src/routes/proxy.js` 的 `requireAuth` 校验 JWT 后，用 `x-internal-token` 调服务端 `/api/assistant/stream`，并透传流式响应。

6. **服务端生成**
   `coza-server/app/routers/assistant.py` 先 `prepare_context`（记忆、历史摘要、RAG），再 `stream_agent` 进入 LangChain 多步循环。

7. **SSE 回到渲染层**
   事件类型：`status`（preparing / generating / working）、`delta`、`metrics`、`error`、`done`。

8. **增量合并与渲染**
   `startChat.ts` 以 32ms 为窗口合并 delta，积压 1200 字符时提前刷新；`run:delta` 写入 Zustand，`ChatView` 通过 `useSmoothText` 平滑展示。

9. **落盘**
   结束后调用 `window.coast.chat.complete(result)` 写入 assistant 消息；落盘失败时仍保留内存内容并提示用户复制。

10. **收尾**
    `run:end` 清空运行状态并刷新会话列表。

---

## 3. SSE 解析：`assistantStream.ts` 逐段理解

### 3.1 chunk 与 frame 的区别

- **chunk**：`reader.read()` 返回的一段网络字节，边界随机，可能包含 0 条、1 条或多条完整 SSE 消息。
- **frame**：以空行（`\n\n` 或 `\r\n\r\n`）分隔的一条完整 SSE 消息。

解析的核心就是：把不定长的 chunk 拼进 buffer，再按空行切出 frame。

### 3.2 关键实现

```ts
const reader = body.getReader()
const decoder = new TextDecoder('utf-8', { fatal: true })
const delimiter = /\r?\n\r?\n/
let buffer = ''
```

- `TextDecoder` 的 `stream: true` 会暂存被网络切断的多字节字符，避免中文被截成乱码。
- `fatal: true` 让非法字节直接抛错，避免静默产出错误文本。
- `buffer` 必须声明在循环外，用来接住「半条消息」。

```ts
buffer += decoder.decode(value, { stream: true })
let match = delimiter.exec(buffer)
while (match) {
  const frame = buffer.slice(0, match.index)
  buffer = buffer.slice(match.index + match[0].length)
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''))
  if (data.length) yield data.join('\n')
  match = delimiter.exec(buffer)
}
```

要点：

- 只取 `data:` 行，心跳注释（`: ping`）会被自然跳过。
- `slice(5)` 去掉 `data:`，再按规范去掉一个可选空格。
- 内层 `while` 负责把 buffer 里已经完整的所有帧一次性剥完。

### 3.3 为什么用 async generator

`readFrames` 是 `async function*`，调用时函数体不执行，返回一个异步迭代器；外部 `for await...of` 每轮隐式 `await next()`，遇到 `yield` 暂停。循环里 `return` / `throw` 会触发迭代器的 `return()`，从而执行 `finally`：

```ts
finally {
  void reader.cancel().catch(() => {})
  reader.releaseLock()
}
```

这保证无论正常结束、解析报错还是用户中断，连接和 reader 锁都会被释放。

### 3.4 错误映射

| 情况 | 处理 |
| --- | --- |
| 请求发不出去 | `无法连接企业网关，请检查网络后重试`，可重试 |
| 401 | 清除本地 Token，提示重新登录 |
| 429 | 提示额度已用完 |
| 408 / 502 / 503 / 504 | 标记为可重试 |
| `error.code = empty_output` | 助手没有返回可显示内容 |
| `error.code = output_limit` | 回复提前结束，可保留或重试 |
| 流正常结束但没有 `done` | 视为连接提前中断，可重试 |

### 3.5 常见坑

- 用 `for...of` 遍历异步迭代器会直接报错，必须 `for await...of`。
- 每次 `read()` 都新建 `TextDecoder` 会把中文切断成乱码。
- 只按 `\n` 切分不兼容 `\r\n`。
- 不限制 buffer 长度，遇到不按协议发分隔符的服务端会持续吃内存；代码里用 `ASSISTANT_INPUT_LIMIT` 兜底。

---

## 4. 流式体验与容错

对应代码：`tool/startChat.ts`、`tool/useSmoothText.ts`、`tool/streamingMarkdown.ts`、`components/ChatView`。

### 4.1 增量合并

```ts
const FLUSH_INTERVAL = 32
const FLUSH_CHARS = 1200
const STREAM_ATTEMPTS = 3
```

- 每个 delta 先进入 `pending`，32ms 后统一 emit 一次 `run:delta`。
- 积压超过 1200 字符立即 flush，避免长回复被批量延迟。
- 这样把「模型输出节奏」和「React 渲染频率」解耦，减少重渲染。

### 4.2 平滑展示

`useSmoothText` 用 `requestAnimationFrame` 逐步推进可见字符，避免整段文字突然跳出；`streamingMarkdown` 按块解析标题、列表、引用、代码围栏，未闭合语法在生成中保持可读。

### 4.3 取消、超时与重试

- `AbortController` 同时服务于「用户点停止」和「全局超时」。
- 超时由 `prepared.timeoutMs` 设置，默认来自设置项 `runTimeoutMs`。
- 首段正文到达前，可重试错误最多尝试 3 次，间隔 600ms × 次数。
- 正文开始后不再自动重试，断流会保留已收内容，由用户手动重试，避免重复输出。
- 重试前清空 `metrics`，避免旧用量残留。

### 4.4 运行隔离

每次提问生成 `runId`，Zustand 只接受当前 `runId` 的事件；切换会话或旧请求迟到时，事件会被丢弃。`run.tools` 只保留最近 8 条工具记录，防止无限增长。

---

## 5. 鉴权与本地能力

### 5.1 登录链路

```text
Login 页面 → POST /gateway/api/auth/login
           → 渲染层 setRequestToken(token)（内存）
           → window.coast.auth.setToken(token)（主进程 safeStorage）
```

- 渲染层内存持有 JWT，用于后续 Axios / Fetch 的 `Authorization`。
- 主进程只负责加密落盘和启动时读取，不参与鉴权判断。
- 401 时渲染层清除内存 Token，主进程同步清理，路由守卫回到 `/login`。

### 5.2 主进程职责

| IPC | 作用 |
| --- | --- |
| `workspacePick` / `workspaceRecent` | 选择与记录工作区 |
| `workspaceTree` / `workspaceRead` | 按需加载文件树、读取源码并做路径/类型/大小校验 |
| `sessionsList` / `sessionCreate` / `sessionGet` / `sessionDelete` | 本地会话 CRUD |
| `chatPrepare` | 写入用户消息、组装 history / memory / use_rag |
| `chatComplete` | 保存 assistant 回复、状态、错误与用量 |
| `settingsGet` / `settingsSave` | 本地设置 |
| `memoryGet` / `memorySave` | 长期记忆 |
| `authTokenGet` / `authTokenSet` | JWT 的 safeStorage 持久化 |

结论：桌面端是「渲染层负责网络与交互，主进程负责文件与持久化」，不是「主进程统一代理所有请求」。

---

## 6. Agent 后台：前端可以快速上手的模块

这一节回答一个实际问题：前端转到 Agent 项目，服务端哪些部分能接、怎么快速理解。

### 6.1 为什么这些模块适合前端

Agent 后台并不等于模型训练。大量工作是**接口协议、JSON 结构、状态流转、CRUD**，和前端日常做的事高度重合：

- HTTP / SSE 本质是事件协议设计；
- Pydantic 模型本质是 TypeScript interface 的运行时版本；
- 会话/消息表本质是前端 store 的服务端版本；
- 工具声明本质是 JSON Schema；
- 取消/恢复本质是状态机。

### 6.2 模块一：SSE 协议拼装（最低门槛）

代码：`coza-server/app/sse.py`

```python
SSE_HEADERS = {
    "Cache-Control": "no-cache",     # 禁止缓存
    "Connection": "keep-alive",      # 长连接
    "X-Accel-Buffering": "no",       # 关闭 Nginx 缓冲，保证逐字输出
}

def sse(data: dict) -> str:
    return f"data: {json.dumps(data, ensure_ascii=False)}\n\n"
```

学习要点：

- 一条消息 = `data: ` + JSON + 两个换行。
- `ensure_ascii=False` 保证中文不被转义。
- 三个响应头缺一不可，尤其是 `X-Accel-Buffering`，否则线上会被反向代理攒包。

前端为什么容易：这段代码和前端手写 EventSource 消息完全同构。

### 6.3 模块二：assistant SSE 接口

代码：`coza-server/app/routers/assistant.py`

请求模型：

```python
class AssistantRequest(BaseModel):
    message: str = Field(min_length=1, max_length=200_000)
    history: list[HistoryMessage] = Field(default_factory=list)
    memory: str = ""
    use_rag: bool = True
```

事件映射：

| 服务端内部事件 | 下发给桌面端 |
| --- | --- |
| `text` | `{"type": "delta", "text": ...}` |
| `tool_call` | `{"type": "status", "stage": "working"}` |
| `tool_result` | `{"type": "status", "stage": "generating"}` |
| `metrics` | 原样下发 |
| `incomplete` | `{"type": "error", "code": "output_limit"}` |
| 结束且有正文 | `{"type": "done"}` |
| 结束但无正文 | `{"type": "error", "code": "empty_output"}` |

接口本体：

```python
@router.post("/api/assistant/stream")
async def assistant_stream(body, _user=Depends(get_internal_or_user)):
    async def event_stream():
        async with aclosing(assistant_events(body)) as events:
            async for event in events:
                yield sse(event)
    return StreamingResponse(event_stream(), media_type="text/event-stream", headers=SSE_HEADERS)
```

学习要点：

- `StreamingResponse` + 异步生成器就是最简 SSE 服务。
- `aclosing` 确保客户端断开时底层生成器被关闭。
- 入参校验、空消息 400、异常转 `error` 事件，都是前端熟悉的边界处理。

### 6.4 模块三：Pydantic 请求校验

代码：`coza-server/app/routers/agent.py`

```python
class CreateRunRequest(BaseModel):
    message: str = Field(min_length=1, max_length=200_000)
    use_rag: bool = True
    memory: str = ""
    max_steps: int | None = Field(default=None, ge=1, le=20)

class ToolResultRequest(BaseModel):
    call_id: str = Field(min_length=1)
    result: str = ""
    error: str = ""
```

学习要点：

- 字段名、默认值、长度与范围约束，等价于前端表单校验的服务端版本。
- 违反约束时 FastAPI 自动返回 422，不需要手写 if。
- 新增字段时给默认值，老客户端不会立刻报错。

### 6.5 模块四：会话 / 消息 / 运行持久化

代码：`coza-server/app/db.py`

四张核心表：

| 表 | 作用 | 关键字段 |
| --- | --- | --- |
| `agent_sessions` | 会话 | `id`、`username`、`title`、`updated_at` |
| `agent_messages` | 消息 | `session_id`、`seq`、`kind`、`content`、`payload` |
| `agent_runs` | 一次运行 | `status`、`step`、`max_steps`、`use_rag`、`error` |
| `agent_tool_calls` | 工具调用 | `id`（模型 call id）、`source`、`status`、`result` |

运行状态机：

```text
running ──> completed
   │
   ├──> awaiting_tool ──> running（tool-result 回传后）
   ├──> failed
   └──> cancelled
```

学习要点：

- `seq` 由 `max(seq) + 1` 生成，保证消息顺序；高并发下应改成唯一索引 + 重试。
- `payload` 保存完整的 LangChain 消息 JSON，恢复时可以直接反序列化。
- 服务端只保存状态，不保存挂起的生成器，因此重启后仍能按 `run_id` 继续。

### 6.6 模块五：会话与运行 CRUD 接口

代码：`coza-server/app/routers/agent.py`

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/api/agent/sessions` | 新建会话 |
| GET | `/api/agent/sessions` | 会话列表 |
| GET | `/api/agent/sessions/{id}` | 会话详情与消息 |
| POST | `/api/agent/sessions/{id}/runs` | 发起一轮运行，返回 SSE |
| POST | `/api/agent/runs/{id}/tool-result` | 回传工具结果，继续 SSE |
| GET | `/api/agent/runs/{id}` | 查询运行状态与待执行工具 |
| POST | `/api/agent/runs/{id}/cancel` | 取消 |
| POST | `/api/agent/runs/{id}/resume` | 断线恢复 |

学习要点：

- 所有查询都带 `username` 过滤，防止越权读别人的会话。
- `POST runs` 与 `tool-result` 都返回 `StreamingResponse`，客户端一次请求推进一段。
- 同一会话正在运行时返回 409，这是最简单的并发控制。

### 6.7 模块六：工具声明与 tool-result 回传

代码：`coza-server/app/agent_runtime.py`

服务端只声明、不执行客户端工具：

```python
def _read_workspace_file(path: str, start_line: int = 1, end_line: int = 400) -> str:
    """读取用户本地工作区内某个文本文件的内容。"""
    return "由客户端执行"

CLIENT_TOOLS = [
    StructuredTool.from_function(_list_workspace_dir, name="list_workspace_dir"),
    StructuredTool.from_function(_read_workspace_file, name="read_workspace_file"),
    StructuredTool.from_function(_search_workspace, name="search_workspace"),
]
```

配合服务端工具：

```python
TOOLS = [
    StructuredTool.from_function(_search_knowledge_base, name="search_knowledge_base"),
    StructuredTool.from_function(_fetch_internal_api, name="fetch_internal_api"),
]
ALL_TOOLS = [*TOOLS, *CLIENT_TOOLS]
```

流程：

```text
模型返回 tool_calls
  ├─ 服务端工具 → 当场执行，写入 ToolMessage，继续循环
  └─ 客户端工具 → 保存 AgentToolCall(pending)，run 置为 awaiting_tool
                   → SSE 下发 awaiting_tool
                   → 桌面端执行后 POST tool-result
                   → 服务端写入结果，继续循环
```

学习要点：

- 工具名 + docstring 就是给模型看的 schema，参数类型来自函数签名。
- `MAX_TOOL_RESULT_CHARS = 16_000` 限制回传体积，避免撑爆上下文。
- tool-result 要按 `call_id` 幂等处理，重复回传不能重复执行。

### 6.8 模块七：上下文拼装（记忆、摘要、RAG）

代码：`coza-server/app/routers/assistant.py` 的 `prepare_context`。

规则：

- `memory` 截断到 4000 字符，作为 system 消息；
- 历史总长度超过 12000 字符时，只保留最近 6 轮原文；
- 更早的内容取最近 24 轮、总长 24000 字符，调用摘要模型压缩到 1500 字符；
- 摘要失败时回退到近期原文，不阻塞主流程；
- RAG 结果由 `_rag_context` 拼进上下文。

学习要点：

- 这是纯字符串与数组处理，前端完全能读懂。
- 关键是「截断 + 摘要 + 回退」三件套，保证上下文不超限且不丢关键信息。

### 6.9 模块八：取消、恢复与错误兜底

- 取消：`POST /runs/{id}/cancel` 把状态改为 `cancelled`，SSE 侧捕获 `CancelledError` 后直接结束。
- 恢复：`POST /runs/{id}/resume` 根据状态决定直接返回 `done`、返回待执行工具，还是继续推进。
- 错误：`_stream` 捕获异常后更新 run 为 `failed`，并下发 `{"type": "error", "code": "generation_failed"}`。

学习要点：

- 状态全部落库，所以「恢复」不是恢复内存对象，而是按状态重新推进。
- 错误必须同时做两件事：更新数据库状态 + 给客户端一个可展示的事件。

### 6.10 哪些不建议前端独立接

| 模块 | 原因 |
| --- | --- |
| 模型调用与 token 计量 | 涉及供应商差异、重试、限流、计费 |
| 数据库迁移与索引设计 | 需要长期数据量与并发经验 |
| 完整鉴权与配额体系 | 涉及安全边界与网关协作 |
| 向量库底层与召回调优 | 涉及 embedding、切分策略、评测 |
| 部署、监控、日志采集 | 属于运维与 SRE 范畴 |

稳妥的简历口径是「熟悉 / 了解 / 能按协议对接」，不写「主导服务端」。

### 6.11 最小上手练习

1. 给 `sse()` 增加 `id` 字段，前端记录最后一条 id，断线时带 `Last-Event-ID` 恢复。
2. 新增一个 `status.stage = "retrying"`，服务端重试时下发，前端展示「正在重连」。
3. 给 `GET /api/agent/sessions` 增加 `limit` / `offset` 分页，并补前端「加载更多」。
4. 新增一个客户端工具声明（只加 schema，不实现执行），观察模型是否会发起调用。
5. 给 `AgentRun` 增加 `GET /runs` 列表接口，前端做「运行历史」面板。

---

## 7. 协议与状态速查

### 7.1 路径对照

| 桌面端调用 | 网关 | 服务端 |
| --- | --- | --- |
| `POST /gateway/api/auth/login` | `/api/auth/login` | `/api/auth/login` |
| `POST /gateway/v1/assistant/stream` | `/v1/assistant/stream` | `/api/assistant/stream` |
| `POST /gateway/api/rag/upload` | `/api/rag/upload` | `/api/upload` |
| `GET /gateway/api/rag/documents` | `/api/rag/documents` | `/api/rag/documents` |
| `POST /gateway/api/agent/sessions` | `/api/agent/sessions` | `/api/agent/sessions` |
| `POST /gateway/api/agent/sessions/{id}/runs` | 同路径 | 同路径 |
| `POST /gateway/api/agent/runs/{id}/tool-result` | 同路径 | 同路径 |

### 7.2 SSE 事件

| 事件 | 字段 | 前端处理 |
| --- | --- | --- |
| `status` | `stage` | 更新阶段提示 |
| `delta` | `text` | 追加正文并合并刷新 |
| `metrics` | `tokens` 等 | 展示用量与耗时 |
| `error` | `code` | 映射为可读文案 |
| `done` | 无 | 结束本轮 |
| `awaiting_tool` | 待执行工具 | 执行本地工具后回传 |

### 7.3 运行状态

| 状态 | 含义 | 下一步 |
| --- | --- | --- |
| `running` | 正在生成 | 等待 SSE |
| `awaiting_tool` | 等待客户端工具 | 执行后 POST tool-result |
| `completed` | 已完成 | 展示结果 |
| `failed` | 失败 | 展示错误，可重试 |
| `cancelled` | 已取消 | 保留已生成内容 |

---

## 8. 简历文案（定稿）

### 8.1 技术栈

```text
熟练使用 JavaScript、HTML、CSS、ES6+、TypeScript，熟悉 React/Vue 及 Zustand 状态管理
熟悉混合 App、小程序、PC 与 Electron 桌面端开发，掌握主进程/渲染进程分层、preload 安全通信与 IPC
熟悉 AI Agent 应用前端链路：SSE 流式解析与增量合并、取消/超时/重试、流式 Markdown 渲染与会话持久化；了解 FastAPI、Pydantic、SQLAlchemy 等 Agent 后台技术，理解会话/运行持久化、tool-result 回传与取消恢复流程
熟练使用 Ant Design、Element UI、Vant、Antv、Canvas、Echarts 等 UI 与可视化库
熟悉 Webpack、Vite、electron-vite 工程化与性能优化，如代码分割、资源压缩、图片优化
熟练使用 Node.js + Express 搭建 BFF 中间层，具备接口聚合、JWT 鉴权、并发控制、日志与 Docker 部署经验
熟悉 Node 服务端海报绘制（Nunjucks + qrcode + Puppeteer 渲染截图 + sharp 压缩）与 WebSocket 即时通讯（心跳保活、断线重连、消息限流）
```

### 8.2 个人总结

```text
具备 Web、H5、小程序、PC 与 Electron 桌面端开发经验，能独立负责技术选型、架构设计到上线的完整链路
有 Node.js 中间层（BFF）实践经验，能承担接口聚合、JWT 鉴权、并发控制、服务端海报生成与 WebSocket 实时通信等跨端能力建设
有技术架构和业务开发的研发经历，参与从 0 到 1 的项目；具备新人面试指导、组内代码规范与发布规范制定经验
适应敏捷开发模式，能快速适应开发节奏，具备良好的沟通协作、问题解决能力和抗压能力
```

### 8.3 项目六

```text
项目六：Coast AI 桌面工作台
项目描述：面向团队研发协作的 AI 桌面应用，支持流式对话、源码引用、团队知识库问答与会话本地持久化；本人负责 Electron 桌面端对话链路与本地能力开发。
技术栈：Electron 33, React 19, TypeScript, Zustand, Ant Design, Fetch, SSE, Axios, electron-vite, FastAPI, Pydantic, SQLAlchemy, LangChain
职责：
1. 负责渲染进程 AI 对话主链路：React 19 + Zustand 管理会话与生成状态，用 fetch 读取 ReadableStream，按 UTF-8 与 SSE 帧边界解析阶段、正文增量和用量，约 32ms 合并一次增量，正文通过 requestAnimationFrame 平滑展示
2. 流式体验与容错：使用运行 ID 隔离多会话增量，AbortController 支持停止与超时；首段正文前对可重试网络错误自动重试（最多 3 次），正文开始后断流保留已收内容并支持手动重试；展示生成阶段、首字延迟、字数与显示速度
3. 登录与请求层：登录、会话恢复、知识库上传与文档管理统一走 Axios，封装 Bearer JWT、超时与 401 处理；JWT 由渲染层内存持有，主进程仅通过 safeStorage 做本机持久化
4. Electron 本地能力：主进程通过 IPC 提供工作区文件树、源码读取与路径/类型/大小校验、会话与设置持久化、长期记忆；对话开始时组装本地上下文，完成后落盘本轮消息
5. 熟悉 Agent 服务端技术链路：FastAPI 提供 SSE 流式接口，Pydantic 做请求校验，SQLAlchemy 持久化会话、运行与消息，支持 tool-result 回传、取消与断线恢复，能按该协议完成前后端对接
```

---

## 9. 面试追问准备

### Q1：为什么用 SSE，不用 WebSocket？

对话是「客户端问、服务端单向流式答」，SSE 基于普通 HTTP，鉴权、代理、重试都更简单；WebSocket 更适合双向高频通信，如弹幕、协同编辑。本项目工具回传用普通 POST，不需要长连接。

### Q2：32ms 合并是怎么定的？

模型增量到达频率不固定，直接每帧 setState 会触发大量重渲染。32ms 接近两帧，既不会明显延迟，又能把多个 delta 合并成一次更新；积压超过 1200 字符时提前刷新，避免长回复被批量阻塞。

### Q3：断线重试会不会重复输出？

只在首段正文到达前自动重试，此时还没有任何内容写入；正文开始后不自动重试，只保留已收内容并让用户手动重试，从机制上避免重复。

### Q4：主进程和渲染进程怎么分工？

渲染层负责网络请求、JWT 内存持有、SSE 解析、状态与交互；主进程负责文件系统、会话与设置落盘、safeStorage 凭据持久化。这样既保留浏览器侧开发效率，又把本地能力收在受控 IPC 后面。

### Q5：JWT 为什么放渲染层内存 + 主进程 safeStorage？

渲染层需要给每个请求加 Authorization，放内存避免写入 localStorage 被 XSS 读取；主进程 safeStorage 只解决「重启后免登录」，不参与鉴权判断。

### Q6：Agent 会话为什么放服务端？

换机、断线、重启后都能恢复；服务端是唯一事实源，桌面端本地 JSON 只是缓存。运行状态落库后，恢复不依赖挂起的内存生成器。

### Q7：tool-result 为什么用 POST 回传，不挂长连接？

每次 HTTP 请求只推进到「完成 / 需要工具 / 失败」之一，服务端可以随时重启；客户端拿到 `awaiting_tool` 后执行本地工具，再 POST 结果继续，协议简单且可恢复。

### Q8：如果要做多模型、多用户？

模型通过网关的 `provider_models` 映射，客户端只认公开模型名；用户维度通过 JWT 的 `username` 贯穿会话、运行和工具调用查询，所有查询都带用户过滤。

---

## 10. 学习路线

### 10.1 前端主线（建议按顺序）

1. `coza-desktop/src/renderer/src/tool/startChat.ts`：一次提问的编排。
2. `coza-desktop/src/renderer/src/tool/assistantStream.ts`：SSE 解析与错误映射。
3. `coza-desktop/src/renderer/src/store/appStore.ts`：会话与运行状态。
4. `coza-desktop/src/main/ipc.ts`：本地上下文与持久化。
5. `coza-desktop/src/preload/index.ts`、`src/shared/*`：跨进程契约。
6. `coza-desktop/src/renderer/src/components/ChatView`、`useSmoothText.ts`、`streamingMarkdown.ts`：流式渲染。

### 10.2 后端主线（按顺序）

1. `coza-server/app/sse.py`：SSE 拼装与响应头。
2. `coza-server/app/routers/assistant.py`：请求模型、上下文拼装、事件映射。
3. `coza-server/app/agent.py`：LangChain 工具与多步循环。
4. `coza-server/app/db.py`：四张表与状态机。
5. `coza-server/app/agent_runtime.py`：客户端工具声明、tool-result、取消/恢复。
6. `coza-server/app/routers/agent.py`：会话与运行接口。
7. `coza-gateway/src/routes/proxy.js`、`routes/agent.js`、`routes/rag.js`：网关转发与鉴权。

### 10.3 网关主线

1. `coza-gateway/src/config.js`：供应商与内部 Token。
2. `coza-gateway/src/routes/proxy.js`：JWT 校验与 assistant 流式转发。
3. `coza-gateway/src/routes/agent.js`：Agent API 代理。
4. `coza-gateway/src/keys.js`：Key 池、加密与冷却。

---

## 11. 术语表

| 术语 | 解释 |
| --- | --- |
| SSE | Server-Sent Events，服务端单向事件流，媒体类型 `text/event-stream` |
| chunk | 一次网络读取得到的字节片段，边界不固定 |
| frame | 以空行分隔的一条完整 SSE 消息 |
| delta | 模型输出的增量文本 |
| tool_call | 模型决定调用工具，包含工具名与参数 |
| tool_result | 工具执行结果，回传给模型继续推理 |
| awaiting_tool | 运行状态：等待客户端执行工具 |
| run | 一次从提问到完成/等待工具的运行实例 |
| RAG | 检索增强生成，先检索知识库再拼进上下文 |
| JWT | 登录令牌，网关签发，桌面端按请求携带 |
| safeStorage | Electron 提供的本机加密存储能力 |
| IPC | Electron 主进程与渲染进程的通信通道 |
| preload | 在渲染层暴露受控 API 的脚本层 |
| BFF | Backend for Frontend，面向前端的中间层 |
| bind_tools | LangChain 把工具 schema 绑定给模型的能力 |
