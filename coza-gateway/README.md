# Coza Gateway

Coza Gateway 是桌面端和其他 API 客户端的统一访问入口。它把用户登录、模型路由、厂商凭据和用量审计集中到一个服务。桌面端发送网关 JWT，网关根据请求转发给 Agent 服务或模型厂商，并将流式回复传回客户端。

目录、关键文件职责和源码阅读顺序见 [功能模块](功能模块.md)。

## 技术栈

Node.js 20+、Express 5、MySQL 8.0、mysql2、jsonwebtoken、bcryptjs 和 dotenv。流式转发使用 Node.js Fetch API 与 Stream API，厂商密钥池使用 AES-256-GCM 加密。

## 本地启动

整套环境的首次准备和一键启动见 [Coza 安装与运行指南](../coza.md)。

1. 启动 MySQL，并准备具有项目建库、建表和写入权限的账号。初始化脚本使用 `coast_gateway` 作为库名。
2. 在本工程目录创建 `.env`，填入下方所需配置。
3. 从 Coza 根目录执行以下命令，安装依赖、初始化数据库并启动网关。

```powershell
cd .\coza-gateway
npm ci
npm run init-db
npm run dev
```

```powershell
Invoke-RestMethod http://127.0.0.1:8787/health
```

健康检查返回 `ok: true` 和 `db: up` 时，网关可以访问 MySQL。开发时用 `npm run dev` 自动监听代码变动，用 `npm start` 普通启动。对话链路还需要启动 [Coza Server](../coza-server/README.md)。

### 配置项

| 环境变量 | 用途 |
| --- | --- |
| `PORT` | 网关端口，默认 `8787` |
| `DB_HOST`、`DB_PORT`、`DB_USER`、`DB_PASSWORD`、`DB_NAME` | 默认地址为 `127.0.0.1:3306`，用户 `root`，数据库 `coast_gateway` |
| `JWT_SECRET`、`JWT_EXPIRES_IN` | 用户登录令牌签名与有效期，默认有效期为 `24h` |
| `SEED_USERNAME`、`SEED_PASSWORD` | `init-db` 创建或更新的体验账号，可在本地 `.env` 自定义 |
| `AGENT_BASE_URL` | Coza Server 的兼容 API 地址，默认 `http://127.0.0.1:8000/v1` |
| `INTERNAL_TOKEN`、`AGENT_INTERNAL_TOKEN` | 内部调用凭据。当前助手转发使用后者，知识库和持久化 Agent 转发使用前者，本地联调将二者设为同一值并与服务端 `INTERNAL_TOKEN` 对齐。 |
| `QWEN_API_KEY`、`DEEPSEEK_API_KEY` | 已选厂商的访问凭据。配置后可用 `init-db` 同步到加密密钥池。 |
| `MASTER_KEY` | 密钥池加密主密钥。迁移已有数据库时需要使用原来的值才能解密历史凭据。 |

`.env` 存放在本地。首次初始化会写入模型目录、体验账号和已配置的厂商凭据，脚本可重复执行。自定义账号前先设好 `SEED_USERNAME` 和 `SEED_PASSWORD`。

## 已实现功能

| 要解决的问题 | 当前功能 |
| --- | --- |
| 各客户端使用不同的模型地址和登录方式 | 用统一 JWT 认证，并通过模型目录将 `qwen-flash`、`qwen-plus`、`deepseek-flash`、`deepseek-reasoner` 和 `agent-chat` 映射到对应上游。Embedding 模型包括 `text-embedding-v3`。 |
| 厂商 Key 容易散落在各客户端 | 集中管理厂商凭据，支持加密入库、按可用性和权重选取凭据，以及失败冷却。兼容对话代理可在适用的上游错误时尝试下一把 Key。 |
| 流式回复经过代理时容易变成整段返回 | 桌面助手和 Agent 入口支持 SSE 转发。桌面助手流会识别完结、异常和用量事件。 |
| 需要了解谁调用了什么模型、用了多少 Token | 对桌面助手流及公开兼容对话、Embedding 入口执行配额校验，记录可取得的用量、耗时、请求状态和 trace ID。用户可查询按模型汇总和最近调用。 |
| 知识库与 Agent 运行需要统一身份 | 鉴权后将用户身份和内部令牌转发给 Coza Server，支持知识库管理及持久化 Agent 会话、运行、工具结果回传、恢复和取消 API。 |

## 主要接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET /health` | 检查网关和 MySQL 连通性 |
| `POST /api/auth/login`、`GET /api/auth/me` | 登录和获取当前账号 |
| `GET /api/models`、`GET /api/usage/summary` | 查询模型目录和用户用量 |
| `POST /v1/assistant/stream` | 桌面端当前对话入口，转发到服务端 `/api/assistant/stream` |
| `POST /v1/chat/completions`、`POST /v1/embeddings`、`GET /v1/models` | OpenAI 兼容接口 |
| `/api/rag/*`、`/api/agent/*` | 知识库与持久化 Agent 接口 |
| `POST /internal/v1/chat/completions`、`POST /internal/v1/embeddings` | 服务端调用模型厂商的内部入口 |

网关入口见 [src/server.js](src/server.js)，桌面 SSE 与模型路由见 [src/routes/proxy.js](src/routes/proxy.js)，数据库初始化见 [scripts/init-db.js](scripts/init-db.js) 和 [sql/schema.sql](sql/schema.sql)。
