require('dotenv').config()

/** 网关运行配置：全部可通过 .env 覆盖 */
module.exports = {
  port: Number(process.env.PORT || 8787),
  jwtSecret: process.env.JWT_SECRET || 'coast-gateway-dev-secret',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  /** 密钥池加密主密钥：生产环境请替换为 KMS 或独立随机值 */
  masterKey: process.env.MASTER_KEY || 'coza-dev-master-key',
  /** 内部服务互信令牌：coza-server 回调网关时携带 */
  internalToken: process.env.INTERNAL_TOKEN || 'coza-internal-token',

  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'coast_gateway',
    connectionLimit: 10
  },

  /** 上游厂商：密钥只存在服务端，客户端永远拿不到 */
  providers: {
    deepseek: {
      label: 'DeepSeek',
      baseURL: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
      apiKey: process.env.DEEPSEEK_API_KEY || ''
    },
    qwen: {
      label: '千问 DashScope',
      baseURL:
        process.env.QWEN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: process.env.QWEN_API_KEY || ''
    },
    /** coza-server：自带 Agent 循环与 RAG，走内部 Token 鉴权 */
    agent: {
      label: 'coza-server Agent',
      baseURL: process.env.AGENT_BASE_URL || 'http://127.0.0.1:8000/v1',
      apiKey: process.env.AGENT_INTERNAL_TOKEN || 'coza-internal-token',
      internal: true
    }
  }
}
