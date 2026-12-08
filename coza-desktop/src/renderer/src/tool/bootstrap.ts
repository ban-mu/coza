import type { AuthSession } from '@shared/types'
import { api } from '@/api/api.js'
import { RequestError, get, setRequestToken } from '@/api/request.js'

export async function restoreSession(): Promise<AuthSession | null> {
  const token = await window.coast.auth.getToken()
  if (!token) return null
  setRequestToken(token)
  try {
    const session = await get<AuthSession>(api.auth.me, {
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
