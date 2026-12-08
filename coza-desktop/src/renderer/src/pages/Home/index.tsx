import { useEffect, useState } from 'react'
import type { AuthSession } from '@shared/types'
import { ChatView } from '@/components/ChatView'
import { Home } from '@/components/Home'
import { Icon } from '@/components/Icon'
import { Sidebar } from '@/components/Sidebar'
import { TitleBar } from '@/components/TitleBar'
import { SettingsPanel } from '@/components/SettingsPanel'
import { FilePreview } from '@/components/FilePreview'
import { useHashRoute } from '@/router/useHashRoute'
import { useAppStore } from '@/store/appStore'
import styles from './index.module.less'

/** 默认路由页（/）：聊天主壳——侧栏 + 顶栏 + 会话视图/空状态 + 设置/预览/通知。 */
export function HomePage() {
  const [loadedSession, setLoadedSession] = useState<AuthSession | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const authSession = useAppStore((state) => state.authSession)
  const activeSession = useAppStore((state) => state.activeSession)
  const running = useAppStore((state) => Boolean(state.run && (!state.run.sessionId || state.run.sessionId === state.activeSession?.id)))
  const notice = useAppStore((state) => state.notice)
  const pickWorkspace = useAppStore((state) => state.pickWorkspace)
  const { navigate } = useHashRoute()

  useEffect(() => {
    if (!authSession) {
      setSettingsOpen(false)
      return
    }
    const { getState, setState } = useAppStore
    const revision = getState().sessionRevision
    void Promise.all([
      window.coast.settings.get(),
      window.coast.sessions.list(),
      window.coast.workspace.recent()
    ]).then(async ([settings, sessions, recent]) => {
      if (getState().authSession !== authSession) return
      setState({ settings, sessions, recent })
      if (sessions.length && getState().sessionRevision === revision) {
        await getState().openSession(sessions[0].id)
      }
      if (getState().authSession === authSession) setLoadedSession(authSession)
    }).catch((error) => {
      if (getState().authSession === authSession) {
        setState({ notice: { type: 'error', text: error instanceof Error ? error.message : '加载本地数据失败' } })
        setLoadedSession(authSession)
      }
    })
  }, [authSession])

  const workspaceRoot = activeSession?.workspaceRoot ?? null
  const workspaceName = workspaceRoot
    ? workspaceRoot.split(/[\\/]/).filter(Boolean).pop()
    : null
  const hasThread = (activeSession?.messages.length ?? 0) > 0 || running

  return (
    <div className={styles.shell}>
      <TitleBar />
      <div className={styles.body}>
        <Sidebar onOpenSettings={() => setSettingsOpen(true)} />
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

          {loadedSession !== authSession ? (
            <div className={styles.loading}>正在加载…</div>
          ) : hasThread ? (
            <ChatView />
          ) : (
            <Home />
          )}
        </main>
      </div>

      {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}
      <FilePreview />

      {notice && (
        <div className={`${styles.toast} ${notice.type === 'error' ? styles.error : ''}`}>
          <span>{notice.text}</span>
          <button className={styles.toastClose} onClick={() => useAppStore.setState({ notice: null })} title="关闭">
            <Icon name="close" size={13} />
          </button>
        </div>
      )}
    </div>
  )
}
