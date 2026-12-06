const crypto = require('node:crypto')
const config = require('./config')

/** 由主密钥派生 32 字节 AES 密钥 */
const AES_KEY = crypto.createHash('sha256').update(config.masterKey).digest()

/** 加密厂商 Key：v1:iv:tag:cipher（全部 base64） */
function encryptKey(plain) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', AES_KEY, iv)
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

function decryptKey(payload) {
  const [version, iv, tag, data] = String(payload).split(':')
  if (version !== 'v1') throw new Error('不支持的密钥格式')
  const decipher = crypto.createDecipheriv('aes-256-gcm', AES_KEY, Buffer.from(iv, 'base64'))
  decipher.setAuthTag(Buffer.from(tag, 'base64'))
  const plain = Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()])
  return plain.toString('utf8')
}

/** 日志/接口展示用：只露首尾各 4 位 */
function maskKey(plain) {
  const text = String(plain || '')
  if (text.length <= 8) return '***'
  return `${text.slice(0, 4)}***${text.slice(-4)}`
}

module.exports = { encryptKey, decryptKey, maskKey }
