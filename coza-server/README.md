# Coza Server

Coza Server 是 Coza 的 AI 执行服务，负责准备模型上下文、检索团队知识、运行工具并持续返回生成结果。把这些逻辑放在服务端，桌面端就能用一套稳定协议展示文本、进度和错误，模型及检索策略也可以集中配置。

目录、关键文件职责和源码阅读顺序见 [功能模块](功能模块.md)。

## 技术栈

Python 3.10+、FastAPI、Uvicorn、Pydantic 2、LangChain 和 OpenAI 兼容模型接口。Agent 状态使用 SQLAlchemy 异步访问 MySQL（驱动 aiomysql，与网关同实例、独立库 `coast_agent`）。知识库使用 pypdf、LangChain 文本切分与 Embedding，向量以 JSON 保存，通过 NumPy 计算余弦相似度。

## 本地启动

整套环境的首次准备和一键启动见 [Coza 安装与运行指南](../coza.md)。

从 Coza 根目录执行：

```powershell
cd .\coza-server
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
if (!(Test-Path .env)) { Copy-Item .env.example .env }
```

按下表填写 `.env`。接入桌面端时，先启动 MySQL 和 [Coza Gateway](../coza-gateway/README.md)。

| 环境变量 | 网关联调配置 |
| --- | --- |
| `LLM_BASE_URL` | `http://127.0.0.1:8787/internal/v1` |
| `LLM_API_KEY` | 填网关 `INTERNAL_TOKEN`，用于服务端向网关请求模型 |
| `INTERNAL_TOKEN` | 用于校验来自网关的助手、知识库和 Agent 请求。本地联调与网关的 `INTERNAL_TOKEN`、`AGENT_INTERNAL_TOKEN` 对齐。 |
| `LLM_MODEL`、`SUMMARY_MODEL` | 可用 `qwen-flash`。摘要模型留空时使用主模型。 |
| `EMBEDDING_MODEL` | 默认 `text-embedding-v3`。Embedding 地址和凭据留空时复用 LLM 配置。 |
| `AGENT_USE_RAG`、`RAG_TOP_K` | 检索开关与返回切片数，默认 `true` 和 `4` |
| `DB_HOST`、`DB_PORT`、`DB_USER`、`DB_PASSWORD`、`DB_NAME` | Agent 数据持久化到 MySQL 的连接参数，默认 `127.0.0.1:3306`、用户和库均为 `coast_agent`。 |
| `DATABASE_URL` | 可选，直接给完整连接串（如 `mysql+aiomysql://user:pass@127.0.0.1:3306/coast_agent`），优先级高于 `DB_*`。 |

首次使用前先建库和专用账号：

```powershell
# 建库 coast_agent 与专用账号 coast_agent（与网关库 coast_gateway 同实例、独立库）
Get-Content .\sql\init_mysql.sql | & "D:\D\ai\coza\mysql-8.0.40-winx64\bin\mysql.exe" --user=root --password
```

```powershell
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

在另一个 PowerShell 终端运行健康检查。

```powershell
Invoke-RestMethod http://127.0.0.1:8000/api/health
```

启动成功后可打开 [Swagger UI](http://127.0.0.1:8000/docs)。健康接口的 `llmConfigured` 表示服务已加载模型凭据配置。若只想验证助手 SSE 和 UI，可以把 `LLM_API_KEY` 留空，服务端会使用 Mock 回答。

## 已实现功能

| 要解决的问题 | 当前功能 |
| --- | --- |
| 对话变长后模型上下文不断增长 | 组装系统提示词、用户记忆及对话历史。历史过阈值时按需生成摘要，保留近期原文，摘要失败时用近期内容继续。 |
| 前端需要把正文、进度、错误分别处理 | 桌面助手协议提供 `status`、`delta`、`metrics`、`done` 和 `error`。SSE 每条 JSON 经 `data:` 下发，以空行分隔。 |
| 模型需要依据团队资料回答 | 支持 PDF 与常见文本上传、后台切分、Embedding、入库进度查询、语义召回和文档管理。客户端可按轮关闭知识库检索与工具调用。 |
| 模型需要多步完成任务 | 服务端按步调用模型和工具，控制最大步数及工具超时，并回传生成状态和用量。使用网关部署时，模型和 Embedding 请求通过网关内部入口访问厂商。 |
| Agent 等待客户端工具时需要恢复状态 | 持久化 Agent API 保存会话、消息、运行和工具调用。当运行进入 `awaiting_tool`，调用方可回传工具结果，再通过 SSE 继续接收输出。支持状态查询、恢复和取消。桌面端当前仍使用独立助手流和本地会话。 |
| 敏感工具不能让模型直接执行 | `read_workspace_file` 和 `run_shell_command` 走人工审批：服务端下发 `approval_request`，桌面端弹系统确认框，结果随 `tool-result` 的 `approved` 回传；拒绝时按失败落库并写入上下文。shell 在桌面端主进程执行，cwd 限定工作区、15 秒超时、输出截断。 |
| 长任务不能依赖某条 HTTP 连接 | `runs` 支持 `background=true`，只落库排队并立即返回 runId，由进程内 worker 抢占推进并把事件写入 `agent_run_events`；`GET /api/agent/runs/{run_id}/events?after=` 可按 seq 重放。 |
| 需要复用现有客户端或调试脚本 | 提供原生对话 SSE、OpenAI 兼容对话接口和服务端独立演示登录。 |

## 主要接口与数据

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/health` | 查看服务运行状态和模型配置 |
| `POST /api/assistant/stream` | 当前桌面助手 SSE 接口，由网关转发 |
| `POST /api/chat/stream`、`POST /v1/chat/completions` | 原生对话 SSE 和 OpenAI 兼容对话 |
| `POST /api/upload`、`GET /api/upload/{job_id}` | 上传文档和查询入库进度 |
| `/api/rag/documents`、`/api/rag/clear` | 知识库文档管理 |
| `/api/agent/sessions`、`/api/agent/runs/{run_id}/...` | 管理持久化会话、运行、工具结果与事件重放（`/events`） |

- Agent 会话、消息、运行、工具调用和运行事件写入 MySQL 库 `coast_agent`，首次启动自动建表，老库由 `_migrate` 补列。
- `data/vectors.json`、`data/rag_docs.json`、`data/uploads/` 保存向量、文档索引和上传原件。上传进度保存在当前进程内，重启后旧任务 ID 会失效。
- [app/main.py](app/main.py) 是应用入口（同时启停后台 worker），[app/routers/assistant.py](app/routers/assistant.py) 定义桌面流，[app/agent_runtime.py](app/agent_runtime.py) 管理持久化 Agent 运行与审批策略，[app/worker.py](app/worker.py) 推进后台运行，[app/rag.py](app/rag.py) 实现知识库入库和召回。
