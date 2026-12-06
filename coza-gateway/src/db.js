const mysql = require('mysql2/promise')
const config = require('./config')

/** 全局连接池，所有查询走这里 */
const pool = mysql.createPool({
  ...config.db,
  waitForConnections: true,
  charset: 'utf8mb4',
  dateStrings: true
})

module.exports = { pool }
