const express = require('express')
const { pool } = require('../db')
const { requireAuth } = require('../auth')

const router = express.Router()

/**
 * 模型可见性：model_policy 为空时默认全员可见；
 * 一旦某模型配置了策略，则只对命中的 all / role / user 开放。
 */
async function loadPolicy() {
  const [rows] = await pool.query(
    'SELECT subject_type, subject_value, public_name, enabled, daily_quota FROM model_policy'
  )
  const policy = new Map()
  for (const row of rows) {
    if (!policy.has(row.public_name)) policy.set(row.public_name, [])
    policy.get(row.public_name).push(row)
  }
  return policy
}

function isVisible(policy, publicName, user) {
  const rules = policy.get(publicName)
  if (!rules) return true
  return rules.some(
    (rule) =>
      rule.enabled === 1 &&
      (rule.subject_type === 'all' ||
        (rule.subject_type === 'role' && rule.subject_value === user.role) ||
        (rule.subject_type === 'user' && rule.subject_value === user.username))
  )
}

/** 客户端可见的模型列表（不含上游真实 ID 与密钥） */
router.get('/', requireAuth, async (req, res) => {
  const [rows] = await pool.query(
    'SELECT public_name, capability, price_in, price_out FROM provider_models WHERE enabled=1 ORDER BY id'
  )
  const policy = await loadPolicy()
  res.json({
    models: rows
      .filter((row) => isVisible(policy, row.public_name, req.user))
      .map((row) => ({
        id: row.public_name,
        capability: row.capability,
        priceIn: Number(row.price_in),
        priceOut: Number(row.price_out)
      }))
  })
})

module.exports = router
