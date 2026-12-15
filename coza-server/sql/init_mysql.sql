-- Coast Agent 服务数据库（coza-server 直连 MySQL）
-- 执行方式：mysql --user=root --password --default-character-set=utf8mb4 < sql/init_mysql.sql
-- 与网关库 coast_gateway 同实例、不同 database、不同账号，互不越权。

CREATE DATABASE IF NOT EXISTS coast_agent
  DEFAULT CHARACTER SET utf8mb4
  COLLATE utf8mb4_general_ci;

-- 专用账号：只授予 coast_agent 库权限，server 不用 root 直连
-- 认证插件与网关一致使用 mysql_native_password，兼容现有客户端配置
CREATE USER IF NOT EXISTS 'coast_agent'@'localhost'
  IDENTIFIED WITH mysql_native_password BY 'hh123456';
CREATE USER IF NOT EXISTS 'coast_agent'@'127.0.0.1'
  IDENTIFIED WITH mysql_native_password BY 'hh123456';

GRANT ALL PRIVILEGES ON coast_agent.* TO 'coast_agent'@'localhost';
GRANT ALL PRIVILEGES ON coast_agent.* TO 'coast_agent'@'127.0.0.1';

FLUSH PRIVILEGES;
