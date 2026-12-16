const express = require('express')
const config = require('../config')
const { requireAuth } = require('../auth')

const router = express.Router()

/**
 * 企业版 Agent 代理。
 * 会话、运行、工具调用状态都在 coza-server 持久化；网关只负责鉴权与转发。
 * 与知识库代理不同：运行接口是 SSE，必须边收边发，不能缓冲。
 */
const SERVER_ORIGIN = (config.providers.agent.baseURL || 'http://127.0.0.1:8000/v1').replace(
  /\/v1\/?$/,
  ''
)

async function forward(req, res, path, init = {}) {
  try {
    const response = await fetch(`${SERVER_ORIGIN}${path}`, {
      ...init,
      headers: {
        'x-internal-token': config.internalToken,
        'x-user-name': req.user.username,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers || {})
      }
    })

    const contentType = response.headers.get('content-type') || 'application/json'
    res.status(response.status)
    res.setHeader('content-type', contentType)

    if (!contentType.includes('text/event-stream')) {
      const body = Buffer.from(await response.arrayBuffer())
      res.send(body)
      return
    }

    // SSE：逐块转发 + 背压，客户端断开时同步取消上游读取
    res.setHeader('cache-control', 'no-cache')
    res.setHeader('x-accel-buffering', 'no')
    res.flushHeaders()
    const reader = response.body.getReader()
    req.on('close', () => reader.cancel().catch(() => {}))
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && !res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve))
      }
    }
    res.end()
  } catch (error) {
    if (res.headersSent) {
      res.end()
      return
    }
    res.status(502).json({
      error: { message: `Agent 服务不可用：${error.message}`, type: 'gateway_error' }
    })
  }
}

const json = express.json({ limit: '2mb' })

/** 会话 */
router.post('/sessions', requireAuth, json, (req, res) =>
  forward(req, res, '/api/agent/sessions', {
    method: 'POST',
    body: JSON.stringify(req.body || {})
  })
)
router.get('/sessions', requireAuth, (req, res) => forward(req, res, '/api/agent/sessions'))
router.get('/sessions/:id', requireAuth, (req, res) =>
  forward(req, res, `/api/agent/sessions/${encodeURIComponent(req.params.id)}`)
)
router.delete('/sessions/:id', requireAuth, (req, res) =>
  forward(req, res, `/api/agent/sessions/${encodeURIComponent(req.params.id)}`, { method: 'DELETE' })
)

/** 发起一次运行（SSE） */
router.post('/sessions/:id/runs', requireAuth, json, (req, res) =>
  forward(req, res, `/api/agent/sessions/${encodeURIComponent(req.params.id)}/runs`, {
    method: 'POST',
    body: JSON.stringify(req.body || {})
  })
)

/** 回传本地工具结果，服务端续跑（SSE） */
router.post('/runs/:id/tool-result', requireAuth, json, (req, res) =>
  forward(req, res, `/api/agent/runs/${encodeURIComponent(req.params.id)}/tool-result`, {
    method: 'POST',
    body: JSON.stringify(req.body || {})
  })
)

/** 运行状态查询 / 断线恢复 / 取消 */
router.get('/runs/:id', requireAuth, (req, res) =>
  forward(req, res, `/api/agent/runs/${encodeURIComponent(req.params.id)}`)
)
/** 后台运行的事件重放：客户端按 seq 游标轮询，长任务不依赖常驻连接 */
router.get('/runs/:id/events', requireAuth, (req, res) => {
  const index = req.originalUrl.indexOf('?')
  const query = index >= 0 ? req.originalUrl.slice(index) : ''
  forward(req, res, `/api/agent/runs/${encodeURIComponent(req.params.id)}/events${query}`)
})
router.post('/runs/:id/resume', requireAuth, (req, res) =>
  forward(req, res, `/api/agent/runs/${encodeURIComponent(req.params.id)}/resume`, { method: 'POST' })
)
router.post('/runs/:id/cancel', requireAuth, (req, res) =>
  forward(req, res, `/api/agent/runs/${encodeURIComponent(req.params.id)}/cancel`, { method: 'POST' })
)

module.exports = router
