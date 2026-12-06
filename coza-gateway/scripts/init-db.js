/**
 * 初始化数据库：建库建表 + 写入模型目录 + 体验账号。
 * 可重复执行：表用 IF NOT EXISTS，种子数据用 INSERT ... ON DUPLICATE KEY UPDATE。
 */
require('dotenv').config()

const fs = require('node:fs')
const path = require('node:path')
const mysql = require('mysql2/promise')
const bcrypt = require('bcryptjs')
const config = require('../src/config')
const { encryptKey } = require('../src/crypto')

const TRIAL_USERNAME = process.env.SEED_USERNAME || 'test'
const TRIAL_PASSWORD = process.env.SEED_PASSWORD || 'hh123456'

const MODELS = [
  ['qwen-flash', 'qwen', 'qwen-flash', 'chat', 0.0003, 0.0006],
  ['qwen-plus', 'qwen', 'qwen-plus', 'chat', 0.0008, 0.002],
  ['deepseek-flash', 'deepseek', 'deepseek-chat', 'chat', 0.0005, 0.0015],
  ['deepseek-reasoner', 'deepseek', 'deepseek-reasoner', 'chat', 0.001, 0.004],
  // coza-server：服务端 Agent（RAG + 多步工具调用），计价暂记 0
  ['agent-chat', 'agent', 'coza-agent', 'chat', 0, 0],
  ['text-embedding-v3', 'qwen', 'text-embedding-v3', 'embedding', 0.00007, 0]
]

async function main() {
  const schema = fs.readFileSync(path.join(__dirname, '../sql/schema.sql'), 'utf-8')

  const admin = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    multipleStatements: true
  })
  await admin.query(schema)
  await admin.end()
  console.log('[init-db] 数据库与表结构就绪：coast_gateway')

  const pool = mysql.createPool({ ...config.db, charset: 'utf8mb4' })

  // 老库迁移：补齐 request_logs 新增列
  const [columns] = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema=? AND table_name='request_logs'`,
    [config.db.database]
  )
  const existing = new Set(columns.map((row) => row.COLUMN_NAME || row.column_name))
  if (!existing.has('trace_id')) {
    await pool.query('ALTER TABLE request_logs ADD COLUMN trace_id CHAR(32) NULL AFTER id')
    await pool.query('ALTER TABLE request_logs ADD INDEX idx_trace (trace_id)')
    console.log('[init-db] 迁移：request_logs 增加 trace_id')
  }
  if (!existing.has('cost')) {
    await pool.query(
      'ALTER TABLE request_logs ADD COLUMN cost DECIMAL(12,6) NOT NULL DEFAULT 0 AFTER completion_tokens'
    )
    console.log('[init-db] 迁移：request_logs 增加 cost')
  }

  for (const [publicName, provider, upstream, capability, priceIn, priceOut] of MODELS) {
    await pool.query(
      `INSERT INTO provider_models (public_name, provider, upstream_model, capability, price_in, price_out)
       VALUES (?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE provider=VALUES(provider), upstream_model=VALUES(upstream_model),
         capability=VALUES(capability), price_in=VALUES(price_in), price_out=VALUES(price_out), enabled=1`,
      [publicName, provider, upstream, capability, priceIn, priceOut]
    )
  }
  console.log(`[init-db] 模型目录写入 ${MODELS.length} 条`)

  // 只同步 .env 对应的种子记录；可重复执行，不复制记录，也不覆盖其他密钥池条目
  const envCredentials = [
    ['deepseek', '来自 .env', process.env.DEEPSEEK_API_KEY],
    ['qwen', '来自 .env', process.env.QWEN_API_KEY]
  ]
  let synced = 0
  for (const [provider, label, key] of envCredentials) {
    if (!key) continue
    const keyCipher = encryptKey(key)
    const [rows] = await pool.query(
      'SELECT id FROM api_credentials WHERE provider=? AND label=? ORDER BY id LIMIT 1',
      [provider, label]
    )
    if (rows.length) {
      await pool.query(
        `UPDATE api_credentials
         SET key_cipher=?, status=1, fail_count=0, cooldown_until=NULL
         WHERE id=?`,
        [keyCipher, rows[0].id]
      )
    } else {
      await pool.query(
        'INSERT INTO api_credentials (provider, label, key_cipher) VALUES (?,?,?)',
        [provider, label, keyCipher]
      )
    }
    synced += 1
  }
  console.log(`[init-db] .env 密钥池加密同步 ${synced} 条，其他凭据保持不变`)

  const hash = await bcrypt.hash(TRIAL_PASSWORD, 10)
  await pool.query(
    `INSERT INTO users (username, password_hash, display_name, role, status, token_quota)
     VALUES (?,?,?,'trial',1,2000000)
     ON DUPLICATE KEY UPDATE password_hash=VALUES(password_hash), role='trial', status=1`,
    [TRIAL_USERNAME, hash, '体验账号']
  )
  console.log(`[init-db] 体验账号：${TRIAL_USERNAME} / ${TRIAL_PASSWORD}`)

  await pool.end()
}

main().catch((error) => {
  console.error('[init-db] 失败：', error.message)
  process.exit(1)
})
