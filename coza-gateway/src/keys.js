const { pool } = require('./db')
const { decryptKey, maskKey } = require('./crypto')

const FAIL_THRESHOLD = 3
const COOLDOWN_SECONDS = 60

function safeDecrypt(cipher) {
  try {
    return decryptKey(cipher)
  } catch {
    return ''
  }
}

/**
 * 取该厂商当前可用的 Key：跳过停用与冷却中的，失败少的优先、权重高的优先。
 * 返回最多 3 把，供上层做失败重试。
 */
async function resolveCredentials(provider) {
  const [rows] = await pool.query(
    `SELECT id, label, key_cipher, weight, fail_count
       FROM api_credentials
      WHERE provider=? AND status=1
        AND (cooldown_until IS NULL OR cooldown_until <= NOW())
      ORDER BY fail_count ASC, weight DESC, COALESCE(last_used_at, '1970-01-01') ASC
      LIMIT 3`,
    [provider]
  )
  return rows
    .map((row) => ({ id: row.id, label: row.label, key: safeDecrypt(row.key_cipher) }))
    .filter((item) => item.key)
}

async function markSuccess(id) {
  if (!id) return
  await pool.query(
    'UPDATE api_credentials SET fail_count=0, cooldown_until=NULL, last_used_at=NOW() WHERE id=?',
    [id]
  )
}

/** 连续失败达到阈值后进入冷却，冷却结束自动恢复参与轮询 */
async function markFailure(id, reason = '') {
  if (!id) return
  // 注意：MySQL 的 SET 按从左到右求值，cooldown 必须写在 fail_count 自增之前
  await pool.query(
    `UPDATE api_credentials
        SET cooldown_until = IF(fail_count + 1 >= ?, DATE_ADD(NOW(), INTERVAL ? SECOND), cooldown_until),
            fail_count = fail_count + 1,
            last_used_at = NOW()
      WHERE id=?`,
    [FAIL_THRESHOLD, COOLDOWN_SECONDS, id]
  )
  if (reason) console.warn(`[keys] credential ${id} 失败：${reason}`)
}

/** 管理/诊断用：返回脱敏后的密钥列表 */
async function listCredentials() {
  const [rows] = await pool.query(
    `SELECT id, provider, label, key_cipher, weight, status, fail_count, cooldown_until, last_used_at
       FROM api_credentials ORDER BY provider, id`
  )
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    label: row.label,
    key: maskKey(safeDecrypt(row.key_cipher)),
    weight: row.weight,
    status: row.status,
    failCount: row.fail_count,
    cooldownUntil: row.cooldown_until,
    lastUsedAt: row.last_used_at
  }))
}

module.exports = { resolveCredentials, markSuccess, markFailure, listCredentials }
