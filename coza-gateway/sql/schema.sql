-- Coast 网关数据库结构
-- 执行方式：npm run init-db（或直接在 Navicat 里运行本文件）

CREATE DATABASE IF NOT EXISTS coast_gateway
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_general_ci;

USE coast_gateway;

-- 用户表：工号/账号登录，trial 为体验账号，token_quota 控制总用量
CREATE TABLE IF NOT EXISTS users (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  username       VARCHAR(64)  NOT NULL UNIQUE,
  password_hash  VARCHAR(100) NOT NULL,
  display_name   VARCHAR(64)  NOT NULL DEFAULT '',
  role           ENUM('admin','member','trial') NOT NULL DEFAULT 'member',
  status         TINYINT      NOT NULL DEFAULT 1 COMMENT '1=启用 0=禁用',
  token_quota    BIGINT       NOT NULL DEFAULT 2000000 COMMENT '可用 token 总额度',
  tokens_used    BIGINT       NOT NULL DEFAULT 0     COMMENT '已消耗 token',
  created_at     DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='网关用户';

-- 模型目录：客户端看到的 public_name 映射到上游真实模型
CREATE TABLE IF NOT EXISTS provider_models (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  public_name    VARCHAR(64) NOT NULL UNIQUE COMMENT '客户端请求时使用的模型名',
  provider       VARCHAR(32) NOT NULL COMMENT 'deepseek | qwen',
  upstream_model VARCHAR(64) NOT NULL COMMENT '上游真实模型 ID',
  capability     ENUM('chat','embedding') NOT NULL DEFAULT 'chat',
  price_in       DECIMAL(10,4) NOT NULL DEFAULT 0 COMMENT '元/千输入 token',
  price_out      DECIMAL(10,4) NOT NULL DEFAULT 0 COMMENT '元/千输出 token',
  enabled        TINYINT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='模型路由表';

-- 调用日志：审计与计费依据
CREATE TABLE IF NOT EXISTS request_logs (
  id                BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  trace_id          CHAR(32) NULL COMMENT '一次请求链路 ID',
  user_id           BIGINT UNSIGNED NOT NULL,
  model             VARCHAR(64) NOT NULL,
  prompt_tokens     INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  cost              DECIMAL(12,6) NOT NULL DEFAULT 0 COMMENT '按模型单价折算的费用（元）',
  latency_ms        INT NOT NULL DEFAULT 0,
  status            VARCHAR(16) NOT NULL DEFAULT 'ok',
  error             VARCHAR(255) NULL,
  created_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_user_time (user_id, created_at),
  KEY idx_model (model),
  KEY idx_trace (trace_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='调用审计日志';

-- 模型可见性：没有策略记录时默认全员可见；有记录时按 all/role/user 匹配
CREATE TABLE IF NOT EXISTS model_policy (
  id            BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  subject_type  ENUM('all','role','user') NOT NULL DEFAULT 'all',
  subject_value VARCHAR(64) NOT NULL DEFAULT '',
  public_name   VARCHAR(64) NOT NULL,
  enabled       TINYINT NOT NULL DEFAULT 1,
  daily_quota   BIGINT NOT NULL DEFAULT 0 COMMENT '0=不限制',
  UNIQUE KEY uniq_policy (subject_type, subject_value, public_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='模型可见性策略';

-- 厂商密钥池：密文存储，支持多把 Key 轮换与失败冷却
CREATE TABLE IF NOT EXISTS api_credentials (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  provider       VARCHAR(32) NOT NULL COMMENT 'deepseek | qwen | ...',
  label          VARCHAR(64) NOT NULL DEFAULT '',
  key_cipher     TEXT NOT NULL COMMENT 'AES-256-GCM 加密后的 Key',
  weight         INT NOT NULL DEFAULT 100 COMMENT '越大越优先',
  status         TINYINT NOT NULL DEFAULT 1 COMMENT '1=启用 0=停用',
  fail_count     INT NOT NULL DEFAULT 0,
  cooldown_until DATETIME NULL,
  last_used_at   DATETIME NULL,
  created_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_provider (provider, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='厂商密钥池';
