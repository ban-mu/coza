const crypto = require('node:crypto')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const express = require('express')
const { pool } = require('../db')
const config = require('../config')
const { resolveCredentials, markSuccess, markFailure } = require('../keys')

const router = express.Router()

/**
 * 内部端点：只给 coza-server 这类可信服务调用。
 * 鉴权用共享 INTERNAL_TOKEN，不校验用户 JWT，也不占用用户配额。
 */
router.use((req, res, next) => {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const token = req.headers['x-internal-token'] || bearer
  if (!config.internalToken || token !== config.internalToken) {
    return res.status(401).json({ error: { message: '内部令牌无效', type: 'unauthorized' } })
  }
  next()
})

async function resolveModel(publicName, capability) {
  const [rows] = await pool.query(
    'SELECT * FROM provider_models WHERE public_name=? AND capability=? AND enabled=1 LIMIT 1',
    [publicName, capability]
  )
  return rows[0]
}

/** 内部调用取第一把可用 Key，池空时回落 .env */
async function pickCredential(providerName) {
  const provider = config.providers[providerName]
  if (!provider) {
    const error = new Error(`未知供应商 ${providerName}`)
    error.status = 500
    throw error
  }
  if (provider.internal) {
    return { id: null, key: provider.apiKey, baseURL: provider.baseURL }
  }
  const [credential] = await resolveCredentials(providerName)
  if (credential) return { ...credential, baseURL: provider.baseURL }
  if (provider.apiKey) return { id: null, key: provider.apiKey, baseURL: provider.baseURL }
  const error = new Error(`网关未配置 ${providerName} 的上游密钥`)
  error.status = 503
  throw error
}

async function forward(req, res, capability, path) {
  const started = Date.now()
  const controller = new AbortController()
  const cancel = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once('close', cancel)

  const publicName = req.body?.model
  const traceId = crypto.randomUUID().replace(/-/g, '')
  res.setHeader('x-trace-id', traceId)

  let row = null
  try {
    row = await resolveModel(publicName, capability)
    if (!row) {
      return res.status(404).json({
        error: { message: `模型 ${publicName} 未在网关注册`, type: 'invalid_request_error' }
      })
    }
    const credential = await pickCredential(row.provider)
    const upstreamBody = { ...req.body, model: row.upstream_model }
    if (upstreamBody.stream) upstreamBody.stream_options = { include_usage: true }

    const upstream = await fetch(`${credential.baseURL}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${credential.key}`
      },
      body: JSON.stringify(upstreamBody),
      signal: controller.signal
    })

    if (!upstream.ok) {
      await markFailure(credential.id, `HTTP ${upstream.status}`)
      const text = await upstream.text()
      console.log(`[internal] ${capability} ${publicName} ${upstream.status} ${Date.now() - started}ms`)
      return res.status(upstream.status).type('application/json').send(text)
    }
    await markSuccess(credential.id)

    if (!upstreamBody.stream) {
      const text = await upstream.text()
      console.log(`[internal] ${capability} ${publicName} ok ${Date.now() - started}ms trace=${traceId}`)
      return res.type('application/json').send(text)
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()
    console.log(`[internal] ${capability} ${publicName} stream ${Date.now() - started}ms trace=${traceId}`)
    await pipeline(Readable.fromWeb(upstream.body), res, { signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return
    const status = error.status || 500
    console.error(`[internal] ${capability} ${publicName} 失败：${error.message}`)
    if (res.headersSent) {
      res.end()
      return
    }
    res.status(status).json({ error: { message: error.message, type: 'gateway_error' } })
  } finally {
    res.off('close', cancel)
  }
}

router.post('/chat/completions', (req, res) => forward(req, res, 'chat', '/chat/completions'))
router.post('/embeddings', (req, res) => forward(req, res, 'embedding', '/embeddings'))

module.exports = router
