const express = require('express')
const { pool } = require('../db')
const { requireAuth } = require('../auth')

const router = express.Router()

/** 当前用户用量：总量 + 按模型聚合（面试时可讲"网关侧统一计量"） */
router.get('/summary', requireAuth, async (req, res) => {
  const [byModel] = await pool.query(
    `SELECT model,
            COUNT(*) AS calls,
            SUM(prompt_tokens) AS promptTokens,
            SUM(completion_tokens) AS completionTokens
       FROM request_logs
      WHERE user_id=?
      GROUP BY model
      ORDER BY calls DESC`,
    [req.user.id]
  )
  const [recent] = await pool.query(
    `SELECT model, prompt_tokens, completion_tokens, latency_ms, status, created_at
       FROM request_logs WHERE user_id=? ORDER BY id DESC LIMIT 20`,
    [req.user.id]
  )
  res.json({
    user: {
      username: req.user.username,
      tokenQuota: req.user.token_quota,
      tokensUsed: req.user.tokens_used
    },
    byModel,
    recent
  })
})

module.exports = router
