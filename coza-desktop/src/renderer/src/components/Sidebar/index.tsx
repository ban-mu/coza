import { useMemo, useState } from 'react'
import { Dropdown, Modal } from 'antd'
import type { SessionMeta } from '@shared/types'
import { Icon } from '../Icon'
import { useAppStore } from '@/store/appStore'
import { useHashRoute } from '@/router/useHashRoute'
import { setRequestToken } from '@/api/request.js'
import styles from './index.module.less'

/** 项目名取工作区路径的最后一段 */
function rootName(root: string): string {
  return root.split(/[\\/]/).filter(Boolean).pop() ?? root
}

interface ProjectGroup {
  root: string | null
  name: string
  sessions: SessionMeta[]
}

export function Sidebar({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { navigate } = useHashRoute()
  const sessions = useAppStore((state) => state.sessions)
  const authSession = useAppStore((state) => state.authSession)
  const activeSession = useAppStore((state) => state.activeSession)
  const recent = useAppStore((state) => state.recent)
  const newSession = useAppStore((state) => state.newSession)
  const createProject = useAppStore((state) => state.createProject)
  const renameProject = useAppStore((state) => state.renameProject)
  const removeProject = useAppStore((state) => state.removeProject)
  const openSession = useAppStore((state) => state.openSession)
  const removeSession = useAppStore((state) => state.removeSession)
  const user = authSession?.user
  const displayName = user?.displayName || user?.username || 'Coza 用户'
  /** 折叠的项目（默认展开，记住用户手动收起的那几个） */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const projectKey = (root: string | null): string => root ?? ''
  const isOpen = (root: string | null): boolean => !collapsed.has(projectKey(root))
  const toggleProject = (root: string | null): void => {
    const key = projectKey(root)
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const expandProject = (root: string): void => {
    setCollapsed((prev) => {
      if (!prev.has(root)) return prev
      const next = new Set(prev)
      next.delete(root)
      return next
    })
  }
  /** 正在重命名的项目（值为项目根目录）与草稿名 */
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const startRename = (root: string, name: string): void => {
    setRenaming(root)
    setRenameDraft(name)
  }
  const commitRename = (root: string): void => {
    const name = renameDraft.trim()
    setRenaming(null)
    if (name) void renameProject(root, name)
  }
  const confirmRemove = (root: string, name: string): void => {
    Modal.confirm({
      title: `移除项目「${name}」？`,
      content: '该项目下的所有对话会一并删除，磁盘上的文件不受影响。',
      okText: '移除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: () => removeProject(root)
    })
  }

  /**
   * 项目 = 工作区根目录。最近打开的工作区即使还没有对话也占一个项目位；
   * 会话按 workspaceRoot 归到各自项目下。
   */
  const projects = useMemo<ProjectGroup[]>(() => {
    const map = new Map<string, ProjectGroup>()
    for (const item of recent) {
      map.set(item.root, { root: item.root, name: item.name || rootName(item.root), sessions: [] })
    }
    for (const session of sessions) {
      const root = session.workspaceRoot ?? null
      const key = root ?? ''
      if (!map.has(key)) {
        map.set(key, { root, name: root ? rootName(root) : '未归入项目', sessions: [] })
      }
      map.get(key)!.sessions.push(session)
    }
    return [...map.values()]
  }, [recent, sessions])

  const signOut = async (): Promise<void> => {
    const { resetAuth } = useAppStore.getState()
    resetAuth()
    try {
      setRequestToken('')
      await window.coza.auth.setToken('')
    } catch (error) {
      useAppStore.setState({ authNotice: error instanceof Error ? error.message : '无法清除已保存的登录凭据' })
    }
  }

  return (
    <aside className={styles.sidebar}>
      <button className={styles.newBtn} onClick={() => void createProject()}>
        <Icon name="plus" size={15} />
        新建对话
      </button>

      <div className={styles.sectionHead}>
        <span>项目</span>
        <button className={styles.sectionBtn} title="新建项目（选择工作区）" onClick={() => void createProject()}>
          <Icon name="plus" size={13} />
        </button>
      </div>

      <div className={styles.list}>
        {projects.length === 0 && <div className={styles.empty}>还没有项目，点击 + 选择工作区</div>}
        {projects.map((project) => {
          const root = project.root
          return (
            <div className={styles.project} key={root ?? '__no_project__'}>
              <div className={styles.projectHead}>
                {root && renaming === root ? (
                  <input
                    className={styles.renameInput}
                    value={renameDraft}
                    autoFocus
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onBlur={() => commitRename(root)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitRename(root)
                      if (event.key === 'Escape') setRenaming(null)
                    }}
                  />
                ) : (
                  <button
                    className={styles.projectMain}
                    title={isOpen(root) ? '收起对话列表' : '展开对话列表'}
                    onClick={() => toggleProject(root)}
                  >
                    <Icon
                      name="chevron"
                      size={11}
                      className={isOpen(root) ? styles.chevronOpen : styles.chevronClosed}
                    />
                    <Icon name="folder" size={14} />
                    <span className={`${styles.projectName} ${root && root === activeSession?.workspaceRoot ? styles.projectActive : ''}`}>
                      {project.name}
                    </span>
                  </button>
                )}
                {root && (
                  <div className={styles.projectActions}>
                    <button
                      className={styles.projectAdd}
                      title="在项目下新建对话"
                      onClick={() => {
                        expandProject(root)
                        void newSession(root)
                      }}
                    >
                      <Icon name="plus" size={13} />
                    </button>
                    <Dropdown
                      trigger={['click']}
                      placement="bottomRight"
                      menu={{
                        items: [
                          { key: 'toggle', label: isOpen(root) ? '收起对话' : '展开对话' },
                          { key: 'rename', label: '重命名项目' },
                          { key: 'remove', label: '移除项目', danger: true }
                        ],
                        onClick: ({ key, domEvent }) => {
                          domEvent.stopPropagation()
                          if (key === 'toggle') toggleProject(root)
                          else if (key === 'rename') startRename(root, project.name)
                          else confirmRemove(root, project.name)
                        }
                      }}
                    >
                      <button className={styles.projectMore} title="更多操作">
                        <Icon name="more" size={14} />
                      </button>
                    </Dropdown>
                  </div>
                )}
              </div>
              {isOpen(root) && project.sessions.length === 0 && (
                <div className={styles.empty}>暂无对话</div>
              )}
              {isOpen(root) && project.sessions.map((session) => (
                <button
                  key={session.id}
                  className={`${styles.item} ${styles.sessionItem} ${activeSession?.id === session.id ? styles.active : ''}`}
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
          )
        })}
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
