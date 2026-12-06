const crypto = require('node:crypto')
const express = require('express')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { StringDecoder } = require('node:string_decoder')
const { pool } = require('../db')
const config = require('../config')
const { requireAuth } = require('../auth')
const { resolveCredentials, markSuccess, markFailure } = require('../keys')

const router = express.Router()

/** 按客户端模型名查路由表 */
async function resolveModel(publicName, capability) {
  const [rows] = await pool.query(
    'SELECT * FROM provider_models WHERE public_name=? AND capability=? AND enabled=1 LIMIT 1',
    [publicName, capability]
  )
  return rows[0]
}

/**
 * 取该供应商可用的上游凭据。内部服务（agent）直接用配置里的 Token；
 * 外部厂商优先走密钥池，池为空时回落到 .env，二者都没有则 503。
 */
async function getCredentials(providerName) {
  const provider = config.providers[providerName]
  if (!provider) {
    const error = new Error(`未知供应商 ${providerName}`)
    error.status = 500
    throw error
  }
  if (provider.internal) {
    return [{ id: null, key: provider.apiKey, baseURL: provider.baseURL }]
  }

  const credentials = await resolveCredentials(providerName)
  if (credentials.length) {
    return credentials.map((item) => ({ ...item, baseURL: provider.baseURL }))
  }
  if (provider.apiKey) {
    return [{ id: null, key: provider.apiKey, baseURL: provider.baseURL }]
  }
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS n FROM api_credentials WHERE provider=? AND status=1',
    [providerName]
  )
  const error = new Error(
    rows[0].n > 0
      ? `${providerName} 的密钥全部处于失败冷却中，请稍后重试`
      : `网关未配置 ${providerName} 的上游密钥（api_credentials 表或 .env 中的 ${providerName.toUpperCase()}_API_KEY）`
  )
  error.status = 503
  throw error
}

/** 写审计日志、折算成本并累加用户已用 token */
async function recordUsage(userId, model, usage, latencyMs, status, errorText, extra = {}) {
  const promptTokens = Number(usage?.prompt_tokens || 0)
  const completionTokens = Number(usage?.completion_tokens || 0)
  const cost =
    (promptTokens / 1000) * Number(extra.priceIn || 0) +
    (completionTokens / 1000) * Number(extra.priceOut || 0)
  await pool.query(
    `INSERT INTO request_logs
       (trace_id, user_id, model, prompt_tokens, completion_tokens, cost, latency_ms, status, error)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      extra.traceId || null,
      userId,
      model,
      promptTokens,
      completionTokens,
      Number(cost.toFixed(6)),
      latencyMs,
      status,
      errorText ? String(errorText).slice(0, 255) : null
    ]
  )
  if (promptTokens + completionTokens > 0) {
    await pool.query('UPDATE users SET tokens_used = tokens_used + ? WHERE id=?', [
      promptTokens + completionTokens,
      userId
    ])
  }
}

function assertQuota(user) {
  if (user.token_quota > 0 && user.tokens_used >= user.token_quota) {
    const error = new Error('体验额度已用完，请联系管理员充值')
    error.status = 429
    throw error
  }
}

/** 从流式 SSE 文本里抓取最后一条 usage（部分厂商只在末尾给） */
function extractUsage(text) {
  const matches = text.match(/"usage"\s*:\s*\{[^}]*\}/g)
  if (!matches || !matches.length) return null
  const raw = matches[matches.length - 1]
  try {
    return JSON.parse(`{${raw}}`).usage
  } catch {
    return null
  }
}

/** 这些状态码说明是钥匙/限流问题，换下一把 Key 有意义 */
function shouldRetry(status) {
  return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500
}

/* ===== POST /v1/assistant/stream ===== */
router.post('/assistant/stream', requireAuth, async (req, res) => {
  const started = Date.now()
  const traceId = crypto.randomUUID().replace(/-/g, '')
  const controller = new AbortController()
  const cancel = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once('close', cancel)
  res.setHeader('x-trace-id', traceId)

  let status = 'error'
  let errorText = null
  let usage = null
  try {
    assertQuota(req.user)
    const agent = config.providers.agent
    const endpoint = new URL('../api/assistant/stream', agent.baseURL.replace(/\/+$/, '') + '/')
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-token': agent.apiKey,
        'x-user-name': req.user.username
      },
      body: JSON.stringify(req.body),
      signal: controller.signal
    })
    if (!upstream.ok || !upstream.body) {
      await upstream.body?.cancel()
      errorText = 'Assistant upstream HTTP ' + upstream.status
      const invalid = upstream.status === 400 || upstream.status === 422
      return res.status(invalid ? 400 : 502).json({
        error: { message: invalid ? '对话输入无效' : '暂时无法连接助手服务' }
      })
    }

    const decoder = new StringDecoder('utf8')
    let pending = ''
    const observe = new Transform({
      transform(chunk, _encoding, callback) {
        pending += decoder.write(chunk)
        let end = pending.indexOf('\n')
        while (end >= 0) {
          const line = pending.slice(0, end)
          pending = pending.slice(end + 1)
          end = pending.indexOf('\n')
          if (!line.startsWith('data: ')) continue
          let event
          try {
            event = JSON.parse(line.slice(6))
          } catch {
            continue
          }
          if (event?.type === 'metrics') {
            usage = { prompt_tokens: event.inputTokens, completion_tokens: event.outputTokens }
          } else if (event?.type === 'done') {
            status = 'ok'
          } else if (event?.type === 'error') {
            errorText = event.code
          }
        }
        callback(null, chunk)
      }
    })

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders()
    await pipeline(Readable.fromWeb(upstream.body), observe, res, { signal: controller.signal })
    if (status !== 'ok') errorText ||= 'Assistant stream ended without completion'
  } catch (error) {
    status = 'error'
    errorText = controller.signal.aborted ? 'Client disconnected' : error.message
    if (!res.headersSent && !res.destroyed) {
      const quotaExceeded = error.status === 429
      res.status(quotaExceeded ? 429 : 502).json({
        error: { message: quotaExceeded ? error.message : '暂时无法连接助手服务' }
      })
    }
  } finally {
    res.off('close', cancel)
    try {
      await recordUsage(req.user.id, 'agent-chat', usage, Date.now() - started, status, errorText, {
        traceId
      })
    } catch (error) {
      console.error('[assistant] audit failed', traceId, error.code || error.name)
    }
  }
})

/* ===== POST /v1/chat/completions ===== */
router.post('/chat/completions', requireAuth, async (req, res) => {
  const started = Date.now()
  const publicName = req.body?.model
  const traceId = crypto.randomUUID().replace(/-/g, '')
  res.setHeader('x-trace-id', traceId)

  let row = null
  try {
    row = await resolveModel(publicName, 'chat')
    if (!row) {
      return res.status(404).json({
        error: { message: `模型 ${publicName} 未在网关注册`, type: 'invalid_request_error' }
      })
    }
    assertQuota(req.user)

    const credentials = await getCredentials(row.provider)
    const upstreamBody = { ...req.body, model: row.upstream_model }
    const streaming = Boolean(upstreamBody.stream)
    // OpenAI 兼容协议下，加这个参数才能拿到 token 用量
    if (streaming) upstreamBody.stream_options = { include_usage: true }

    let upstream = null
    let used = null
    let lastStatus = 502
    let lastBody = ''

    for (const credential of credentials) {
      used = credential
      try {
        const response = await fetch(`${credential.baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${credential.key}`,
            // 内部服务（coza-server）信任网关注入的身份，不再二次校验用户 JWT
            ...(config.providers[row.provider].internal
              ? { 'x-internal-token': credential.key, 'x-user-name': req.user.username }
              : {})
          },
          body: JSON.stringify(upstreamBody)
        })
        if (response.ok) {
          upstream = response
          break
        }
        lastStatus = response.status
        lastBody = await response.text()
        await markFailure(credential.id, `HTTP ${lastStatus}`)
        if (!shouldRetry(lastStatus)) break
      } catch (error) {
        lastStatus = 502
        lastBody = JSON.stringify({ error: { message: error.message } })
        await markFailure(credential.id, error.message)
      }
    }

    if (!upstream) {
      await recordUsage(req.user.id, publicName, null, Date.now() - started, 'error', lastBody, {
        traceId,
        priceIn: row.price_in,
        priceOut: row.price_out
      })
      return res
        .status(lastStatus)
        .type('application/json')
        .send(lastBody || JSON.stringify({ error: { message: '上游全部不可用' } }))
    }

    await markSuccess(used?.id)

    if (!streaming) {
      const json = await upstream.json()
      await recordUsage(req.user.id, publicName, json.usage, Date.now() - started, 'ok', null, {
        traceId,
        priceIn: row.price_in,
        priceOut: row.price_out
      })
      return res.json(json)
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()

    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    let tail = ''
    let usage = null

    req.on('close', () => {
      void reader.cancel().catch(() => {})
    })

    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      res.write(chunk)
      // 只保留尾部片段用于解析 usage，避免无限增长
      tail = (tail + chunk).slice(-4000)
      const parsed = extractUsage(tail)
      if (parsed) usage = parsed
    }
    res.end()
    await recordUsage(req.user.id, publicName, usage, Date.now() - started, 'ok', null, {
      traceId,
      priceIn: row.price_in,
      priceOut: row.price_out
    })
  } catch (error) {
    const status = error.status || 500
    await recordUsage(req.user.id, publicName, null, Date.now() - started, 'error', error.message, {
      traceId,
      priceIn: row?.price_in,
      priceOut: row?.price_out
    })
    if (res.headersSent) {
      res.end()
      return
    }
    res.status(status).json({ error: { message: error.message, type: 'gateway_error' } })
  }
})

/* ===== POST /v1/embeddings ===== */
router.post('/embeddings', requireAuth, async (req, res) => {
  const started = Date.now()
  const publicName = req.body?.model
  const traceId = crypto.randomUUID().replace(/-/g, '')
  res.setHeader('x-trace-id', traceId)

  let row = null
  try {
    row = await resolveModel(publicName, 'embedding')
    if (!row) {
      return res.status(404).json({
        error: { message: `向量模型 ${publicName} 未在网关注册`, type: 'invalid_request_error' }
      })
    }
    assertQuota(req.user)

    const [credential] = await getCredentials(row.provider)
    const upstream = await fetch(`${credential.baseURL}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${credential.key}`
      },
      body: JSON.stringify({ ...req.body, model: row.upstream_model })
    })
    const text = await upstream.text()
    if (!upstream.ok) {
      await markFailure(credential.id, `HTTP ${upstream.status}`)
      await recordUsage(req.user.id, publicName, null, Date.now() - started, 'error', text, {
        traceId,
        priceIn: row.price_in,
        priceOut: row.price_out
      })
      return res.status(upstream.status).type('application/json').send(text)
    }
    await markSuccess(credential.id)

    let usage = null
    try {
      usage = JSON.parse(text).usage || null
    } catch {
      usage = null
    }
    await recordUsage(req.user.id, publicName, usage, Date.now() - started, 'ok', null, {
      traceId,
      priceIn: row.price_in,
      priceOut: row.price_out
    })
    res.type('application/json').send(text)
  } catch (error) {
    const status = error.status || 500
    await recordUsage(req.user.id, publicName, null, Date.now() - started, 'error', error.message, {
      traceId,
      priceIn: row?.price_in,
      priceOut: row?.price_out
    })
    res.status(status).json({ error: { message: error.message, type: 'gateway_error' } })
  }
})

module.exports = router
