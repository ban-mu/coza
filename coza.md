# Coza 安装、运行与架构指南

Coza 是一个 AI 研发协作桌面工作台。三个子项目放在同一个 Git 仓库，分别安装依赖。跨项目的安装、启动和联调步骤集中在这里，各子项目 README 保留自身的代码入口和实现细节。

## 1. 三个项目的关系

| 项目 | 默认本地端口 | 职责 |
| --- | --- | --- |
| [coza-desktop](coza-desktop/README.md) | 5173（Vite 开发页面） | Electron + React。管理会话、工作区、文件引用和流式交互。Renderer 请求网关并消费 SSE，通过 `window.coast` 操作本地文件和会话。 |
| [coza-gateway](coza-gateway/README.md) | 8787 | Express + MySQL。负责登录、鉴权、模型路由、厂商密钥池、配额和审计。 |
| [coza-server](coza-server/README.md) | 8000 | FastAPI + LangChain。负责上下文、历史摘要、Agent 工具编排和 RAG。 |
| MySQL | 3306 | 保存网关的用户、模型目录、加密凭据和调用记录；服务端 Agent 数据另用同实例的 `coast_agent` 库。 |

~~~text
Electron Renderer
    → 网关 POST /v1/assistant/stream
    → 服务端 POST /api/assistant/stream
    → 网关 /internal/v1/chat/completions 或 /internal/v1/embeddings
    → 配置的模型厂商
~~~

桌面端传入当前提问、对话历史和用户记忆。服务端按需总结较早历史，与近期原文一起构造上下文。SSE 增量经网关回到 Electron 渲染进程，由渲染进程解析并更新 React。网关也提供独立的 OpenAI 兼容接口。

当前采用 Gateway 代调模型。两个方案的凭据边界、请求链路和 SSE 回流对比见 [Coza Agent 模型调用技术方案](技术方案.md)。

## 2. 从代码仓安装

### 2.1 安装工具并克隆

在 Windows 安装 [Git](https://git-scm.com/download/win)、[Node.js](https://nodejs.org/) 20 或更高版本及 [Python](https://www.python.org/downloads/windows/) 3.10 或更高版本。Coza 现有本地环境使用 Python 3.12。安装后重新打开 PowerShell，确认命令可用，再克隆仓库。仓库地址使用 Git 托管平台上显示的实际 URL。

~~~powershell
git --version
node --version
npm --version
python --version

$repoUrl = Read-Host '粘贴 Coza 仓库的克隆地址'
git clone $repoUrl coza
Set-Location .\coza
~~~

### 2.2 准备 MySQL

从 [MySQL 官方归档](https://downloads.mysql.com/archives/community/) 下载 MySQL Community Server 8.0.40 的 Windows x64 ZIP 版。在 Coza 根目录下解压，保证可执行文件路径是 `.\mysql-8.0.40-winx64\bin\mysqld.exe`。已复制到 Coza 根目录的 MySQL 可以继续使用。

- ZIP 新解压且没有 `data` 时，启动脚本会初始化本机开发数据库，账号为 `root`，初始密码为空。
- 已有 `data` 时，脚本会沿用这套数据和账号。迁移已有库时，先正常停止源实例，再复制完整数据目录。若要继续用旧密钥池，保留网关原来的 `MASTER_KEY`。
- 脚本优先找根目录里的 MySQL，其次查看根目录上一级。要使用其他路径，可在运行脚本的同一个 PowerShell 里设置 `$env:MYSQL_HOME`。

### 2.3 安装项目依赖

下面从 Coza 根目录执行。旧机器复制过来的 `.venv` 和 `node_modules` 可以在新位置重新安装，尤其是记录了旧绝对路径的 Python 虚拟环境。

~~~powershell
Push-Location .\coza-gateway
npm ci
Pop-Location

Push-Location .\coza-server
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
if (!(Test-Path .env)) { Copy-Item .env.example .env }
Pop-Location

Push-Location .\coza-desktop
npm ci
Pop-Location
~~~

### 2.4 配置两份 .env

新克隆时创建 `coza-gateway/.env`，并编辑上一步生成的 `coza-server/.env`。已有本机配置时按需补字段。以下为本地模板，替换标注的值后再启动。

**coza-gateway/.env**

~~~dotenv
PORT=8787
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=
DB_NAME=coast_gateway

JWT_SECRET=replace-with-a-local-random-value
MASTER_KEY=replace-with-another-local-random-value
INTERNAL_TOKEN=replace-with-a-shared-random-value
AGENT_INTERNAL_TOKEN=replace-with-a-shared-random-value
AGENT_BASE_URL=http://127.0.0.1:8000/v1

SEED_USERNAME=test
SEED_PASSWORD=replace-with-your-local-password
QWEN_API_KEY=
DEEPSEEK_API_KEY=
~~~

**coza-server/.env 中用于网关联调的配置**

~~~dotenv
INTERNAL_TOKEN=replace-with-a-shared-random-value
LLM_BASE_URL=http://127.0.0.1:8787/internal/v1
LLM_API_KEY=
LLM_MODEL=qwen-flash
SUMMARY_MODEL=qwen-flash
EMBEDDING_MODEL=text-embedding-v3
~~~

本地联调可将网关侧的 `INTERNAL_TOKEN`、`AGENT_INTERNAL_TOKEN` 和服务端的 `INTERNAL_TOKEN` 设置为同一个随机值。首次验证安装时，可让服务端的 `LLM_API_KEY` 留空，助手会返回模拟 SSE。要使用真实模型，在网关填所选厂商的 Key，并将服务端 `LLM_API_KEY` 设为网关的 `INTERNAL_TOKEN`。服务端的 Embedding 地址和凭据留空时复用 LLM 配置，默认的 `text-embedding-v3` 需要配置千问凭据。

第一次启动时，脚本会在 `coast_gateway` 缺失时运行初始化，建立模型目录和体验账号。若已存在库，但需要主动同步新增的模型配置、体验账号或密钥池中的环境变量记录，请在 MySQL 运行时到 `coza-gateway` 执行 `npm run init-db`。重复初始化会按当前 `SEED_*` 更新对应的体验账号。

## 3. 启动、检查与停止

双击 [coza.cmd](coza.cmd) 即可启动，也可以在根目录运行以下命令。状态和停止命令分别在需要时使用。

~~~powershell
.\coza.cmd start
.\coza.cmd status
.\coza.cmd stop
~~~

脚本按 **MySQL → 网关 → FastAPI → Electron** 启动。后端健康检查通过后才启动桌面端。默认端口被其他实例占用时，脚本会报出冲突。停止命令只处理脚本记录的进程，MySQL 使用网关的数据库账号正常关库，该账号需要 `SHUTDOWN` 权限。

启动后在新终端检查后端，再在 Electron 里用 `SEED_USERNAME` 和 `SEED_PASSWORD` 对应的账号登录。已有库使用库里已初始化的账号。

~~~powershell
Invoke-RestMethod http://127.0.0.1:8787/health
Invoke-RestMethod http://127.0.0.1:8000/api/health
~~~

网关健康页应返回 `db: up`。服务端应返回 `status: ok`。只用模拟流时，`llmConfigured` 为 `false` 是预期行为。网页 API 可在 [FastAPI Swagger UI](http://127.0.0.1:8000/docs) 查看。排障日志在根目录的 `logs`，每个进程有各自的 `*.out.log` 和 `*.err.log`。单独运行某个进程的命令见第 1 节各项目 README。

## 4. 验收与排查流式交互

- 登录后发一条带标题、列表和代码块的提问，确认正文逐步显示，Markdown 能随输出更新，最后可复制回复。
- 收到正文后点停止，检查部分回复保留。点击重试本轮，检查用户提问没有重复插入。首段正文前只有可重试的网络错误会自动重试，最多 3 次尝试。收到正文后的断流会保留已有内容，等待手动重试。
- 生成中向上滚动或切换会话，再回到最新回复和原会话。增量按运行 ID 隔离。渲染进程约每 32 ms 合并增量，积压到 1200 字符时提前更新，再按帧平滑显示。
- 在设置中导入 PDF 或文本，打开知识库，然后提问仅文档中存在的信息。关闭知识库后的请求携带 `use_rag: false`，走普通模型对话。要让助手读取本地项目文件，可从工作区预览里点击「引用到对话」。
- 检查响应协议时，助手流使用 `status`、`delta`、`metrics`、`done` 和 `error`。每个 SSE 事件是一段 `data:` JSON，事件之间用空行分隔。打开 F12 → Network，选择 `assistant/stream` 查看流式请求。[桌面端调试说明](coza-desktop/README.md#请求链路与调试)

## 5. 持久化 Agent API

桌面端当前使用上面的助手流及本地会话。网关和服务端还提供 `/api/agent/*`，将会话、消息、运行和工具请求写入数据库。数据落在 MySQL 的 `coast_agent` 库（与网关同实例、独立库和专用账号 `coast_agent`），首次启动自动建表，建库脚本为 `coza-server/sql/init_mysql.sql`。

| 路径 | 用途 |
| --- | --- |
| `POST /api/agent/sessions`、`GET /api/agent/sessions` | 创建或列出会话 |
| `GET /api/agent/sessions/{id}` | 读取会话和已保存的消息 |
| `POST /api/agent/sessions/{id}/runs` | 发起运行并获取 SSE，接收 `message`、`use_rag`、`memory` 和可选的 `max_steps` |
| `GET /api/agent/runs/{id}` | 查询运行和待执行工具 |
| `POST /api/agent/runs/{id}/tool-result` | 回传工具结果，服务端通过 SSE 续跑 |
| `POST /api/agent/runs/{id}/resume`、`POST /api/agent/runs/{id}/cancel` | 从已保存状态继续或取消运行 |

模型要求调用本地工具时，服务端通过 `tool_request` 与 `awaiting_tool` 通知调用方，再等它通过 `tool-result` 回传 `call_id`、`result` 或 `error`。后端已声明列目录、读文件和搜索工作区三类工具，桌面端尚未接入这一工具回传协议。本次启动验证覆盖现用的桌面助手和真实账号链路。

## 6. Git 与换机迁移

- 根目录的 [.gitignore](.gitignore) 排除了 MySQL 目录与 ZIP、`.venv`、`node_modules`、`.env`、构建产物、运行数据和日志。源码、依赖锁文件、依赖清单和 `.env.example` 随仓库提交。子项目原有的忽略规则可以保留。
- 换电脑保留网关数据时，应单独备份 MySQL 和本机环境配置，并保留原加密主密钥。服务端知识库数据位于 `coza-server/data`，包含向量、文档索引和上传原件。服务端 Agent 会话已与网关同库实例，备份 MySQL 时把 `coast_gateway` 和 `coast_agent` 两个库一起备份即可。
- Electron 的本地会话和偏好位于应用的 `userData/data`，独立于服务器数据库。共用的架构和操作文档写在这里，各工程的实现说明留在子项目 README。
