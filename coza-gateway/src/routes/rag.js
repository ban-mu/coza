const express = require('express')
const config = require('../config')
const { requireAuth } = require('../auth')

const router = express.Router()

/**
 * 企业知识库代理：客户端只持网关 JWT，向量化与召回全部在 coza-server。
 * 网关用内部令牌 + 用户身份转发，客户端永远接触不到服务端凭据或向量库。
 */
const SERVER_ORIGIN = (config.providers.agent.baseURL || 'http://127.0.0.1:8000/v1').replace(
  /\/v1\/?$/,
  ''
)

function internalHeaders(username, contentType) {
  return {
    'x-internal-token': config.internalToken,
    'x-user-name': username,
    ...(contentType ? { 'content-type': contentType } : {})
  }
}

async function forward(req, res, path, init = {}) {
  try {
    const response = await fetch(`${SERVER_ORIGIN}${path}`, {
      ...init,
      headers: {
        ...internalHeaders(req.user.username, init.contentType),
        ...(init.headers || {})
      }
    })
    const body = Buffer.from(await response.arrayBuffer())
    res
      .status(response.status)
      .type(response.headers.get('content-type') || 'application/json')
      .send(body)
  } catch (error) {
    res.status(502).json({
      error: { message: `知识库服务不可用：${error.message}`, type: 'gateway_error' }
    })
  }
}

/** 上传文档：客户端上传 multipart，网关原样转发给 coza-server 异步入库 */
router.post(
  '/upload',
  requireAuth,
  express.raw({ type: 'multipart/form-data', limit: '12mb' }),
  (req, res) =>
    forward(req, res, '/api/upload', {
      method: 'POST',
      contentType: req.headers['content-type'],
      body: req.body
    })
)

/** 查询入库进度 */
router.get('/upload/:jobId', requireAuth, (req, res) =>
  forward(req, res, `/api/upload/${encodeURIComponent(req.params.jobId)}`)
)

/** 知识库文档列表 */
router.get('/documents', requireAuth, (req, res) => forward(req, res, '/api/rag/documents'))

/** 删除单个文档 */
router.delete('/documents/:docId', requireAuth, (req, res) =>
  forward(req, res, `/api/rag/documents/${encodeURIComponent(req.params.docId)}`, {
    method: 'DELETE'
  })
)

/** 清空知识库 */
router.post('/clear', requireAuth, (req, res) =>
  forward(req, res, '/api/rag/clear', { method: 'POST' })
)

module.exports = router
