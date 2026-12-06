const express = require('express')
const bcrypt = require('bcryptjs')
const { pool } = require('../db')
const { sign, requireAuth, tokenExpiresAt } = require('../auth')

const router = express.Router()

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.display_name,
    role: user.role,
    tokenQuota: user.token_quota,
    tokensUsed: user.tokens_used
  }
}

/** 账号密码登录：体验账号 test，返回 JWT 供客户端主进程使用 */
router.post('/login', async (req, res) => {
  const { username, password } = req.body || {}
  if (!username || !password) {
    return res.status(400).json({ error: { message: '请填写用户名和密码', type: 'invalid_request' } })
  }
  const [rows] = await pool.query('SELECT * FROM users WHERE username=? LIMIT 1', [username])
  const user = rows[0]
  if (!user || user.status !== 1 || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: { message: '用户名或密码错误', type: 'unauthorized' } })
  }
  const token = sign(user)
  return res.json({ token, user: publicUser(user), expiresAt: tokenExpiresAt(token) })
})

/** 查询当前登录态与配额；鉴权规则与模型请求完全一致 */
router.get('/me', requireAuth, async (req, res) => {
  return res.json({
    user: publicUser(req.user),
    expiresAt: req.auth && req.auth.exp ? req.auth.exp * 1000 : null
  })
})

module.exports = router
