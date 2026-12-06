const jwt = require('jsonwebtoken')
const config = require('./config')
const { pool } = require('./db')

function sign(user) {
  return jwt.sign(
    { uid: user.id, username: user.username, role: user.role },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn }
  )
}

/** 给主进程安排本地到期提醒；不延长服务端 JWT 的有效期 */
function tokenExpiresAt(token) {
  const payload = jwt.decode(token)
  return payload && typeof payload === 'object' && payload.exp ? payload.exp * 1000 : null
}

/** 从 Authorization: Bearer <token> 解析出用户 */
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  if (!token) {
    return res.status(401).json({ error: { message: '缺少访问令牌', type: 'unauthorized' } })
  }
  let payload
  try {
    payload = jwt.verify(token, config.jwtSecret)
  } catch {
    return res.status(401).json({ error: { message: '令牌无效或已过期', type: 'unauthorized' } })
  }
  const [rows] = await pool.query('SELECT * FROM users WHERE id=? LIMIT 1', [payload.uid])
  const user = rows[0]
  if (!user || user.status !== 1) {
    return res.status(403).json({ error: { message: '账号不存在或已被禁用', type: 'forbidden' } })
  }
  req.user = user
  req.auth = payload
  next()
}

module.exports = { sign, requireAuth, tokenExpiresAt }
