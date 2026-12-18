import { useEffect, useRef, useState } from 'react'
import type { FileNode } from '@shared/types'
import { Icon } from '../Icon'
import { useAppStore } from '../../store/appStore'
import styles from './index.module.less'

function TreeNode({ node, depth, onPreview }: {
  node: FileNode
  depth: number
  onPreview: (path: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [children, setChildren] = useState<FileNode[] | null>(null)
  const [loading, setLoading] = useState(false)

  const toggle = async (): Promise<void> => {
    if (node.type === 'file') return
    const next = !open
    setOpen(next)
    if (next && !children) {
      setLoading(true)
      try {
        setChildren(await window.coza.workspace.tree(node.path))
      } catch {
        setChildren([])
      } finally {
        setLoading(false)
      }
    }
  }

  return (
    <div>
      <button
        className={styles.node}
        style={{ paddingLeft: 8 + depth * 12 }}
        onClick={() => {
          if (node.type === 'file') onPreview(node.path)
          else void toggle()
        }}
        title={node.path}
      >
        {node.type === 'dir' ? (
          <Icon name="chevron" size={11} className={open ? styles.open : styles.closed} />
        ) : (
          <span className={styles.dot} />
        )}
        <Icon name={node.type === 'dir' ? 'folder' : 'file'} size={13} />
        <span className={styles.name}>{node.name}</span>
        {loading && <span className={styles.more}>…</span>}
      </button>
      {open && node.type === 'dir' && (
        <div>
          {children?.map((child) => (
            <TreeNode key={child.path} node={child} depth={depth + 1} onPreview={onPreview} />
          ))}
          {children && !children.length && (
            <div className={styles.empty} style={{ paddingLeft: 22 + depth * 12 }}>
              (空)
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function FileTree({ root }: { root: string | null }) {
  const [nodes, setNodes] = useState<FileNode[]>([])
  const [error, setError] = useState('')
  const previewRequest = useRef(0)

  const openPreview = async (path: string): Promise<void> => {
    const { getState, setState } = useAppStore
    const { authSession, activeSession, preview } = getState()
    const request = ++previewRequest.current
    const isCurrent = () => {
      const state = getState()
      return previewRequest.current === request &&
        state.authSession === authSession &&
        state.activeSession?.id === activeSession?.id &&
        state.activeSession?.workspaceRoot === activeSession?.workspaceRoot &&
        state.preview === preview
    }
    try {
      const file = await window.coza.workspace.readFile(path)
      console.log(file, 'file22')
      if (isCurrent()) setState({ preview: file })
    } catch (error) {
      if (isCurrent()) {
        setState({ notice: { type: 'error', text: error instanceof Error ? error.message : '读取文件失败' } })
      }
    }
  }

  useEffect(() => {
    let alive = true
    setNodes([])
    setError('')
    if (!root) return
    window.coza.workspace
      .tree('')
      .then((list) => {
        console.log(list, 'treerList')
        if (alive) setNodes(list)
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
      previewRequest.current += 1
    }
  }, [root])

  if (!root) return <div className={styles.empty}>选择主工作区后显示文件树</div>
  if (error) return <div className={styles.empty}>{error}</div>

  return (
    <div className={styles.tree}>
      {nodes.map((node) => (
        <TreeNode key={node.path} node={node} depth={0} onPreview={(path) => void openPreview(path)} />
      ))}
      {!nodes.length && <div className={styles.empty}>(空目录)</div>}
    </div>
  )
}
