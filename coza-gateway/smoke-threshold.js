const mysql = require("mysql2/promise")
const config = require("./src/config")
const keys = require("./src/keys")
const crypto = require("./src/crypto")
;(async () => {
  const pool = await mysql.createConnection({ ...config.db })
  const [ins] = await pool.query(
    "INSERT INTO api_credentials (provider,label,key_cipher) VALUES (?,?,?)",
    ["smoke", "threshold-test", crypto.encryptKey("sk-x")]
  )
  const id = ins.insertId
  for (let i = 1; i <= 3; i++) {
    await keys.markFailure(id, "test")
    const [rows] = await pool.query("SELECT fail_count, cooldown_until FROM api_credentials WHERE id=?", [id])
    console.log("after failure", i, JSON.stringify(rows[0]))
  }
  await keys.markSuccess(id)
  const [rows] = await pool.query("SELECT fail_count, cooldown_until FROM api_credentials WHERE id=?", [id])
  console.log("after success", JSON.stringify(rows[0]))
  await pool.query("DELETE FROM api_credentials WHERE id=?", [id])
  await pool.end()
})().catch((e) => { console.error(e); process.exit(1) })
