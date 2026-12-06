import { useEffect } from 'react'
import { ChatView } from './components/ChatView'
import { Home } from './components/Home'
import { Icon } from './components/Icon'
import { Sidebar } from './components/Sidebar'
import { TitleBar } from './components/TitleBar'
import { SettingsPanel } from './components/SettingsPanel'
import { FilePreview } from './components/FilePreview'
import { LoginPage } from './components/LoginPage'
import { DebugPanel } from './components/DebugPanel'
import { useAppStore } from './store/appStore'
import styles from './App.module.less'

/** 开发模式：渲染层由 dev server 以 http:// 提供；生产构建走 file:// */
const isDev = location.protocol === 'http:'

export default function App() {

  const ready = useAppStore((state) => state.ready)
  const authStatus = useAppStore((state) => state.authStatus)
  const bootstrap = useAppStore((state) => state.bootstrap)
  const handleUnauthorized = useAppStore((state) => state.handleUnauthorized)
  const handleEvent = useAppStore((state) => state.handleEvent)
  const activeSession = useAppStore((state) => state.activeSession)
  const running = useAppStore((state) => Boolean(state.run && (!state.run.sessionId || state.run.sessionId === state.activeSession?.id)))
  const settingsOpen = useAppStore((state) => state.settingsOpen)
  const notice = useAppStore((state) => state.notice)
  const clearNotice = useAppStore((state) => state.clearNotice)
  const pickWorkspace = useAppStore((state) => state.pickWorkspace)

  useEffect(() => {
    const offUnauthorized = window.coast.auth.onUnauthorized(handleUnauthorized)
    void bootstrap()
    return offUnauthorized
  }, [bootstrap, handleUnauthorized])

  useEffect(() => {
    if (authStatus !== 'authenticated') return
    return window.coast.chat.onEvent(handleEvent)
  }, [authStatus, handleEvent])

  if (authStatus === 'checking') {
    return (
      <div className={styles.shell}>
        <TitleBar simplified />
        <div className={styles.loading}>正在检查登录状态…</div>
      </div>
    )
  }

  if (authStatus === 'unauthenticated') {
    return (
      <div className={styles.shell}>
        <TitleBar simplified />
        <LoginPage />
      </div>
    )
  }

  const workspaceRoot = activeSession?.workspaceRoot ?? null
  const workspaceName = workspaceRoot
    ? workspaceRoot.split(/[\\/]/).filter(Boolean).pop()
    : null
  const hasThread = (activeSession?.messages.length ?? 0) > 0 || running

  return (
    <div className={styles.shell}>
      <TitleBar />
      <div className={styles.body}>
        <Sidebar />
        <main className={styles.main}>
          <div className={styles.topbar}>
            <span className={styles.assistantTitle}>Coast 助手</span>

            <div className={styles.topRight}>
              <button className={styles.workspaceChip} onClick={() => void pickWorkspace()}>
                <Icon name="folder" size={13} />
                <span className={styles.chipText}>{workspaceName ?? '选择主工作区'}</span>
              </button>
            </div>
          </div>

          {!ready ? (
            <div className={styles.loading}>正在加载…</div>
          ) : hasThread ? (
            <ChatView />
          ) : (
            <Home />
          )}
        </main>
      </div>

      {settingsOpen && <SettingsPanel />}
      <FilePreview />
      {isDev && <DebugPanel />}

      {notice && (
        <div className={`${styles.toast} ${notice.type === 'error' ? styles.error : ''}`}>
          <span>{notice.text}</span>
          <button className={styles.toastClose} onClick={clearNotice} title="关闭">
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
    </div>
  )
}
