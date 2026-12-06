const express = require('express')
const cors = require('cors')
const config = require('./config')
const { pool } = require('./db')

const app = express()

app.use(cors())
app.use(express.json({ limit: '20mb' }))

/** 健康检查：客户端设置页可用来测试网关连通性 */
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1')
    res.json({ ok: true, service: 'coast-gateway', version: '0.1.0', db: 'up' })
  } catch (error) {
    res.status(503).json({ ok: false, db: 'down', message: error.message })
  }
})

app.use('/api/auth', require('./routes/auth'))
app.use('/api/models', require('./routes/models'))
app.use('/api/usage', require('./routes/usage'))
// 企业知识库：网关鉴权后转发 coza-server，客户端不接触服务端凭据
app.use('/api/rag', require('./routes/rag'))
// 企业版 Agent：会话/运行持久化在 coza-server，SSE 运行流与工具结果回传
app.use('/api/agent', require('./routes/agent'))
// 桌面端助手流与 OpenAI 兼容端点均由 JWT 鉴权
app.use('/v1', require('./routes/proxy'))
// 内部服务端点：coza-server 回调，共享 INTERNAL_TOKEN
app.use('/internal/v1', require('./routes/internal'))

// OpenAI 兼容的模型列表（部分客户端会探测）
app.get('/v1/models', async (_req, res) => {
  const [rows] = await pool.query(
    "SELECT public_name FROM provider_models WHERE enabled=1 AND capability='chat'"
  )
  res.json({
    object: 'list',
    data: rows.map((row) => ({ id: row.public_name, object: 'model', owned_by: 'coast-gateway' }))
  })
})

app.use((error, _req, res, _next) => {
  res.status(500).json({ error: { message: error.message, type: 'gateway_error' } })
})

app.listen(config.port, () => {
  console.log(`[coast-gateway] listening on http://127.0.0.1:${config.port}`)
  console.log(`[coast-gateway] OpenAI 兼容地址：http://127.0.0.1:${config.port}/v1`)
})
