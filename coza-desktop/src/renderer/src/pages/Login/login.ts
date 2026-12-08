import type { AuthSession } from '@shared/types'
import { api } from '@/api/api.js'
import { post, setRequestToken } from '@/api/request.js'

export async function login(credentials: { username: string; password: string }): Promise<AuthSession> {
  const { token, user, expiresAt } = await post<AuthSession & { token?: string }>(api.auth.login, credentials, {
    authenticated: false,
    fallback: '登录失败'
  })
  if (!token || !user) throw new Error('网关登录响应不完整，请稍后重试')
  await window.coast.auth.setToken(token)
  setRequestToken(token, expiresAt)
  return { user, expiresAt }
}
