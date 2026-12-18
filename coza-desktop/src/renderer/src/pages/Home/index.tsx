import { useEffect, useState } from 'react'
import type { AuthSession } from '@shared/types'
import { ChatView } from '@/components/ChatView'
import { Home } from '@/components/Home'
import { Icon } from '@/components/Icon'
import { Sidebar } from '@/components/Sidebar'
import { TitleBar } from '@/components/TitleBar'
import { SettingsPanel } from '@/components/SettingsPanel'
import { CodePanel } from '@/components/CodePanel'
import { FileTree } from '@/components/FileTree'
import { useAppStore } from '@/store/appStore'
import styles from './index.module.less'

/**
 * 默认路由页（/）：四栏布局。
 * 侧边栏（项目/对话） | 对话区 | 代码栏（有打开的 tab 才出现） | 文件目录栏（有项目时出现）
 */
export function HomePage() {
  const [loadedSession, setLoadedSession] = useState<AuthSession | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const authSession = useAppStore((state) => state.authSession)
  const activeSession = useAppStore((state) => state.activeSession)
  const tabs = useAppStore((state) => state.tabs)
  const running = useAppStore((state) => Boolean(state.run && (!state.run.sessionId || state.run.sessionId === state.activeSession?.id)))
  const notice = useAppStore((state) => state.notice)

  useEffect(() => {
    if (!authSession) {
      setSettingsOpen(false)
      return
    }
    const { getState, setState } = useAppStore
    const revision = getState().sessionRevision
    void Promise.all([
      window.coza.settings.get(),
      window.coza.sessions.list(),
      window.coza.workspace.recent()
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
            <span className={styles.assistantTitle}>Coza 助手</span>
          </div>

          {loadedSession !== authSession ? (
            <div className={styles.loading}>正在加载…</div>
          ) : hasThread ? (
            <ChatView />
          ) : (
            <Home />
          )}
        </main>

        {tabs.length > 0 && <CodePanel />}

        {workspaceRoot && (
          <aside className={styles.files}>
            <div className={styles.filesHead} title={workspaceRoot}>
              <Icon name="folder" size={13} />
              <span className={styles.filesName}>{workspaceName ?? '文件'}</span>
            </div>
            <FileTree root={workspaceRoot} />
          </aside>
        )}
      </div>

      {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}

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
