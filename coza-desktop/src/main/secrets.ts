import { safeStorage } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './store'

type SecretMap = Record<string, string>

function secretsFile(): string {
  return join(dataDir(), 'secrets.json')
}

function readSecrets(): SecretMap {
  const file = secretsFile()
  if (!existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as SecretMap
  } catch {
    return {}
  }
}

function writeSecrets(map: SecretMap): void {
  writeFileSync(secretsFile(), JSON.stringify(map), 'utf-8')
}

const GATEWAY_TOKEN_KEY = 'gateway'

/** 桌面端只写网关 JWT；不再提供通用的厂商 API Key 写入入口 */
export function setGatewayToken(token: string): void {
  const map = readSecrets()
  if (!token.trim()) {
    delete map[GATEWAY_TOKEN_KEY]
    writeSecrets(map)
    return
  }
  if (safeStorage.isEncryptionAvailable()) {
    map[GATEWAY_TOKEN_KEY] = `enc:${safeStorage.encryptString(token.trim()).toString('base64')}`
  } else {
    map[GATEWAY_TOKEN_KEY] = `raw:${Buffer.from(token.trim(), 'utf-8').toString('base64')}`
  }
  writeSecrets(map)
}

export function getGatewayToken(): string {
  const value = readSecrets()[GATEWAY_TOKEN_KEY]
  if (!value) return ''
  try {
    if (value.startsWith('enc:')) {
      return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'))
    }
    if (value.startsWith('raw:')) {
      return Buffer.from(value.slice(4), 'base64').toString('utf-8')
    }
  } catch {
    return ''
  }
  return ''
}

export function clearGatewayToken(): void {
  setGatewayToken('')
}
