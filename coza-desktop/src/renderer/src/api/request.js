import axios from 'axios'
import { GATEWAY_PREFIX } from '@shared/gateway'

const client = axios.create({
  baseURL: GATEWAY_PREFIX,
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

/** @typedef {Omit<import('axios').AxiosRequestConfig, 'method' | 'data' | 'url' | 'baseURL'> & { authenticated?: boolean, fallback?: string }} RequestOptions */

/**
 * @template T
 * @param {string} path
 * @param {RequestOptions & Pick<import('axios').AxiosRequestConfig, 'method' | 'data'>} options
 * @returns {Promise<T>}
 */
async function request(path, options) {
  const {
    authenticated = true,
    fallback = '请求失败',
    ...config
  } = options
  const authorization = authenticated ? gatewayAuthorization() : undefined
  try {
    const response = await client.request({
      ...config,
      url: path,
      headers: { ...config.headers, ...(authorization && { authorization }) }
    })
    return response.data
  } catch (error) {
    const response = axios.isAxiosError(error) ? error.response : undefined
    if (response?.status === 401) invalidateGatewayToken(authorization)
    const detail = response?.data?.detail || response?.data?.error?.message
    throw new RequestError(
      response
        ? (typeof detail === 'string' ? detail : `${fallback}（HTTP ${response.status}）`)
        : '无法连接企业网关，请检查 coza-gateway 后重试。',
      response?.status
    )
  }
}

/**
 * @template T
 * @param {string} path
 * @param {RequestOptions} [options]
 * @returns {Promise<T>}
 */
export function get(path, options) {
  return request(path, { ...options, method: 'GET' })
}

/**
 * @template T
 * @param {string} path
 * @param {unknown} [data]
 * @param {RequestOptions} [options]
 * @returns {Promise<T>}
 */
export function post(path, data, options) {
  return request(path, { ...options, method: 'POST', data })
}

/**
 * @template T
 * @param {string} path
 * @param {RequestOptions} [options]
 * @returns {Promise<T>}
 */
export function del(path, options) {
  return request(path, { ...options, method: 'DELETE' })
}
