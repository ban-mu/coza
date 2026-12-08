import { Icon } from '../Icon'
import { FileTree } from '../FileTree'
import { useAppStore } from '@/store/appStore'
import { useHashRoute } from '@/router/useHashRoute'
import { setRequestToken } from '@/api/request.js'
import styles from './index.module.less'

export function Sidebar({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { navigate } = useHashRoute()
  const sessions = useAppStore((state) => state.sessions)
  const authSession = useAppStore((state) => state.authSession)
  const activeSession = useAppStore((state) => state.activeSession)
  const recent = useAppStore((state) => state.recent)
  const newSession = useAppStore((state) => state.newSession)
  const openSession = useAppStore((state) => state.openSession)
  const removeSession = useAppStore((state) => state.removeSession)
  const pickWorkspace = useAppStore((state) => state.pickWorkspace)
  const user = authSession?.user
  const displayName = user?.displayName || user?.username || 'Coast 用户'
  const signOut = async (): Promise<void> => {
    const { resetAuth } = useAppStore.getState()
    resetAuth()
    try {
      setRequestToken('')
      await window.coast.auth.setToken('')
    } catch (error) {
      useAppStore.setState({ authNotice: error instanceof Error ? error.message : '无法清除已保存的登录凭据' })
    }
  }

  return (
    <aside className={styles.sidebar}>
      <button className={styles.newBtn} onClick={() => void newSession()}>
        <Icon name="plus" size={15} />
        新会话
      </button>

      <div className={styles.sectionHead}>
        <span>项目</span>
        <button className={styles.sectionBtn} title="选择主工作区" onClick={() => void pickWorkspace()}>
          <Icon name="plus" size={13} />
        </button>
      </div>

      <div className={`${styles.list} ${styles.projectList}`}>
        {recent.length === 0 && <div className={styles.empty}>还没有项目，点击右侧 + 选择主工作区</div>}
        {recent.map((item) => (
          <button
            key={item.root}
            className={styles.item}
            title={item.root}
            onClick={() => void pickWorkspace()}
          >
            <Icon name="folder" size={14} />
            <span className={styles.itemText}>{item.name}</span>
          </button>
        ))}
      </div>

      <div className={styles.sectionHead}>
        <span>文件</span>
      </div>
      <div className={`${styles.list} ${styles.fileList}`}>
        <FileTree root={activeSession?.workspaceRoot ?? null} />
      </div>

      <div className={styles.sectionHead}>
        <span>会话</span>
      </div>
      <div className={styles.list}>
        {sessions.length === 0 && <div className={styles.empty}>暂无会话</div>}
        {sessions.map((session) => (
          <button
            key={session.id}
            className={`${styles.item} ${activeSession?.id === session.id ? styles.active : ''}`}
            onClick={() => void openSession(session.id)}
            title={session.title}
          >
            <span className={styles.itemText}>{session.title}</span>
            <span
              className={styles.itemDelete}
              role="button"
              tabIndex={-1}
              title="删除会话"
              onClick={(event) => {
                event.stopPropagation()
                void removeSession(session.id)
              }}
            >
              <Icon name="trash" size={13} />
            </span>
          </button>
        ))}
      </div>

      <div className={styles.footer}>
        <div className={styles.user} title={user ? `${user.username} · ${user.role}` : undefined}>
          <span className={styles.avatar}>{displayName.slice(0, 1).toUpperCase()}</span>
          <span className={styles.userName}>{displayName}</span>
        </div>
        <button className={styles.footerBtn} title="设置" onClick={onOpenSettings}>
          <Icon name="settings" size={15} />
        </button>
        <button className={styles.workspaceChip} onClick={() => navigate('/finance')} title="SPA 路由测试">
          <Icon name="folder" size={13} />
          <span className={styles.chipText}>财务</span>
        </button>
        <button
          className={`${styles.footerBtn} ${styles.logoutBtn}`}
          title="退出登录"
          onClick={() => void signOut()}
        >
          退出
        </button>
      </div>
    </aside>
  )
}
