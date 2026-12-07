import type { AuthSession } from '@shared/types'
import { RequestError, request, setRequestToken } from './request.js'

export async function login(credentials: { username: string; password: string }): Promise<AuthSession> {
  const { token, user, expiresAt } = await request<AuthSession & { token?: string }>('/api/auth/login', {
    method: 'POST',
    data: credentials,
    authenticated: false,
    label: '登录',
    fallback: '登录失败'
  })
  if (!token || !user) throw new Error('网关登录响应不完整，请稍后重试')
  await window.coast.auth.setToken(token)
  setRequestToken(token, expiresAt)
  return { user, expiresAt }
}

export async function restoreSession(): Promise<AuthSession | null> {
  const token = await window.coast.auth.getToken()
  if (!token) return null
  setRequestToken(token)
  try {
    const session = await request<AuthSession>('/api/auth/me', {
      label: '校验登录态',
      fallback: '登录状态校验失败'
    })
    setRequestToken(token, session.expiresAt)
    return session
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) return null
    // 网关暂时不可用时保留磁盘上的凭据。
    setRequestToken('')
    throw error
  }
}

export async function logout(): Promise<void> {
  setRequestToken('')
  await window.coast.auth.setToken('')
}
