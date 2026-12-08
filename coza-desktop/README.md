# Coza Desktop

Coza Desktop（应用窗口名 Coast Desktop）是面向团队研发协作的 AI 桌面工作台。可以在同一个窗口里浏览本地项目、引用源码、询问团队知识库，也可以发起普通 AI 对话。当前工程重点是 AI 前端体验：把到达节奏不固定的模型输出，转换成可停止、可重试、可滚动回看的回复。

目录、关键文件职责和源码阅读顺序见 [功能模块](功能模块.md)。

## 技术栈

| 层 | 技术与职责 |
| --- | --- |
| Renderer | React 19、TypeScript、Zustand、Axios、Fetch、Less 和 Ant Design 6，负责网关请求、会话状态和流式渲染 |
| Main / Preload | Electron 33、Node.js、`contextBridge` 和 IPC，负责本地文件访问、会话保存和持久化登录凭据 |
| 内容展示 | 流式 Markdown 块解析，工作区代码预览使用 highlight.js |
| 构建和打包 | electron-vite、Vite 5 和 electron-builder，开发窗口和 Windows 安装包使用同一份应用代码 |

## 本地启动

整套环境的首次准备和一键启动见 [Coza 安装与运行指南](../coza.md)。

需要 Node.js 20+ 和 npm。完整对话的启动顺序是 **MySQL → coza-gateway → coza-server → coza-desktop**。先按 [网关 README](../coza-gateway/README.md) 和 [服务端 README](../coza-server/README.md) 配置并启动后端。

从 Coza 根目录执行：

```powershell
cd .\coza-desktop
npm ci
npm run dev
```

Electron 窗口会打开。使用网关初始化的体验账号登录，即 `SEED_USERNAME` 和 `SEED_PASSWORD` 对应的账号。Vite 开发页面由 Electron 加载，桌面功能依赖 preload 提供的 `window.coast`。

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动开发环境和 Electron 窗口 |
| `npm run typecheck` | 检查主进程和渲染进程的 TypeScript 类型 |
| `npm run build` | 构建应用 |
| `npm run preview` | 在 Electron 中预览构建产物 |
| `npm run dist` | 打包 Windows 安装产物 |

## 已实现功能

| 要解决的问题 | 当前功能 |
| --- | --- |
| 模型增量可能被任意拆包，突发输出容易拖慢页面 | 渲染进程按 UTF-8 和 SSE 边界解析后合并增量，通常约每 32 ms 更新一次，积压到 1200 字符时提前更新。正文用 `requestAnimationFrame` 平滑展示。 |
| Markdown 半截语法会造成闪动或误排版 | 按块渲染标题、列表、引用、分隔线和围栏代码。未闭合的内容在生成中保持可读，已完成的块复用，代码可单独复制。 |
| 长时间等待、断流和重复输出让用户难以判断状态 | 显示生成阶段、首字延迟、字数和显示速度。首段正文到达前对可重试的网络错误自动重试，最多 3 次尝试。停止、超时或正文开始后的断流会保留已收到的内容，可手动重试本轮。 |
| 用户阅读上文或切换聊天时，输出容易打断操作 | 使用运行 ID 隔离增量。会话保存在本机，草稿由渲染层管理，支持切回生成中的会话。滚动到上文后可手动回到最新回复。 |
| 提问时需要附上本地代码 | 支持工作区文件树、带语法高亮的代码预览，以及引用文件到本轮对话。由主进程读取引用内容并校验路径、文件类型和大小。 |
| 团队知识与普通问题需要不同的上下文 | 支持知识库开关、文档导入和列表管理，以及本地保存用户偏好。知识库切分、向量化和检索由服务端完成。 |

## 请求链路与调试

```text
React → POST /gateway/v1/assistant/stream → 同源代理 → Gateway → Server
React → preload / IPC → Electron Main（准备本地上下文、保存会话和凭据）
```

登录、会话校验和知识库通过 Axios 请求，统一处理 Bearer JWT、超时和 401。渲染进程在内存中持有调用网关所需的 JWT，主进程负责本机持久化。业务路径集中在 [api.js](src/renderer/src/api/api.js)。

开发时由 [Vite server.proxy](electron.vite.config.ts) 把 `/gateway/*` 转发给网关；构建产物从 `coza://app/` 加载，用 [Electron 协议处理器](src/main/appProtocol.ts) 实现同一路径的转发。两者都移除 `/gateway` 前缀，默认网关为 `http://127.0.0.1:8787`。连接其他机器时，在启动应用前设置网关地址：

```powershell
$env:COZA_GATEWAY_ORIGIN = 'https://gateway.example.com'
npm run dev
```

对话使用 `fetch` 发起带 JSON 和 Bearer JWT 的 POST，读取响应的 `ReadableStream`。停止和超时通过 `AbortController` 中断请求，正文到达后的断流会保留已收到的内容。打开 F12 → Network 可查看 `/gateway` 请求，选择 `assistant/stream` 查看 SSE，或在 [assistant.ts](src/renderer/src/api/assistant.ts) 的读流循环观察 `frame`。

桌面端目前使用助手流与本地会话。持久化 Agent 会话、运行恢复和本地工具回传接口已在后端提供，桌面端尚未接入这条链路。

## 代码与数据入口

| 位置 | 内容 |
| --- | --- |
| [src/main/ipc.ts](src/main/ipc.ts) | 工作区与桌面 IPC、准备本地对话上下文并保存本轮消息 |
| [src/renderer/src/api](src/renderer/src/api) | Axios 请求封装、登录、知识库 API，以及网关助手 SSE |
| [src/renderer/src/store/runAssistant.ts](src/renderer/src/store/runAssistant.ts) | 生成生命周期、取消、超时、重试和增量合并 |
| [src/preload/index.ts](src/preload/index.ts) | 向 React 暴露的 `window.coast` 接口 |
| [src/renderer/src/components](src/renderer/src/components) | 输入框、对话、富文本、文件预览和设置 |
| [src/renderer/src/lib](src/renderer/src/lib) | 平滑输出和流式 Markdown 解析 |
| Electron `userData/data/` | 本地会话 `sessions/`、设置 `settings.json`、长期记忆 `memory.md`、工作区记录和网关登录凭据 |

Electron 接口可查阅 [主进程 API 清单](docs/Electron主进程API清单.md)。
