import { useEffect } from 'react'
import { TitleBar } from './components/TitleBar'
import { HomePage } from '@/pages/Home'
import { LoginPage } from '@/pages/Login'
import { Finance } from '@/pages/Finance'
import { useHashRoute } from './router/useHashRoute'
import { restoreSession } from '@/tool/bootstrap'
import { onUnauthorized } from '@/api/request.js'
import { useAppStore } from '@/store/appStore'
import styles from './App.module.less'

export default function App() {
  const authStatus = useAppStore((state) => state.authStatus)
  const { path, navigate } = useHashRoute()

  // 启动时恢复登录态（全局，只做一次）
  useEffect(() => {
    const { getState, setState } = useAppStore
    const offUnauthorized = onUnauthorized(({ message }) => {
      getState().resetAuth(message)
    })
    void restoreSession().then((session) => {
      if (getState().authStatus !== 'checking') return
      if (session) setState({ authStatus: 'authenticated', authSession: session, authNotice: null })
      else getState().resetAuth()
    }).catch((error) => {
      if (getState().authStatus === 'checking') {
        getState().resetAuth(error instanceof Error ? error.message : '暂时无法连接企业网关')
      }
    })
    return offUnauthorized
  }, [])

  // 路由鉴权守卫：未登录只能停在 /login，已登录不留在 /login
  useEffect(() => {
    if (authStatus === 'checking') return
    if (authStatus === 'unauthenticated' && path !== '/login') {
      navigate('/login')
    } else if (authStatus === 'authenticated' && path === '/login') {
      navigate('/')
    }
  }, [authStatus, path, navigate])

  if (authStatus === 'checking') {
    return (
      <div className={styles.shell}>
        <TitleBar simplified />
        <div className={styles.loading}>正在检查登录状态…</div>
      </div>
    )
  }

  // 未登录：无论 URL 是什么都渲染登录页（守卫会把 hash 同步到 /login）
  if (authStatus === 'unauthenticated') return <LoginPage />

  // 已登录：按路由切换
  if (path === '/finance') return <Finance />
  return <HomePage />
}
