import axios from 'axios'
import { beginNetLog } from '../lib/netlog'

export const GATEWAY_ORIGIN = 'http://127.0.0.1:8787'

const client = axios.create({
  baseURL: GATEWAY_ORIGIN,
  timeout: 30_000
})

let gatewayToken = ''
let expiryTimer

/** @type {Set<(payload: { message: string }) => void>} */
const unauthorizedListeners = new Set()

/** @param {(payload: { message: string }) => void} listener */
export function onUnauthorized(listener) {
  unauthorizedListeners.add(listener)
  return () => { unauthorizedListeners.delete(listener) }
}

/** @param {string} token @param {number | null} expiresAt */
export function setRequestToken(token, expiresAt = null) {
  gatewayToken = token
  clearTimeout(expiryTimer)
  if (token && expiresAt) {
    const authorization = gatewayAuthorization()
    const expire = () => {
      const remaining = expiresAt - Date.now()
      if (remaining <= 0) invalidateGatewayToken(authorization)
      else expiryTimer = setTimeout(expire, Math.min(remaining, 2_000_000_000))
    }
    expire()
  }
}

export function gatewayAuthorization() {
  if (!gatewayToken) throw new RequestError('登录已失效，请重新登录。', 401)
  return 'Bearer ' + gatewayToken
}

/** @param {string | undefined} authorization */
export function invalidateGatewayToken(authorization) {
  if (!gatewayToken || authorization !== 'Bearer ' + gatewayToken) return
  setRequestToken('')
  void window.coast.auth.setToken('').catch(() => {})
  for (const listener of unauthorizedListeners) {
    listener({ message: '登录已过期，请重新登录。' })
  }
}

export class RequestError extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

/**
 * @template T
 * @param {string} path
 * @param {import('axios').AxiosRequestConfig & { authenticated?: boolean, label?: string, fallback?: string }} [options]
 * @returns {Promise<T>}
 */
export async function request(path, options = {}) {
  const {
    authenticated = true,
    label = path,
    fallback = '请求失败',
    ...config
  } = options
  const authorization = authenticated ? gatewayAuthorization() : undefined
  const trace = beginNetLog({
    label,
    method: config.method?.toUpperCase() ?? 'GET',
    url: GATEWAY_ORIGIN + path
  })
  try {
    const response = await client.request({
      ...config,
      url: path,
      headers: { ...config.headers, ...(authorization && { authorization }) }
    })
    trace.respond(response.status)
    trace.finish()
    return response.data
  } catch (error) {
    const response = axios.isAxiosError(error) ? error.response : undefined
    if (response) trace.respond(response.status)
    if (response?.status === 401) invalidateGatewayToken(authorization)
    const detail = response?.data?.detail || response?.data?.error?.message
    const failure = new RequestError(
      response
        ? (typeof detail === 'string' ? detail : `${fallback}（HTTP ${response.status}）`)
        : '无法连接企业网关，请检查 coza-gateway 后重试。',
      response?.status
    )
    trace.fail(failure)
    throw failure
  }
}
