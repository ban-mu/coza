import { useMemo } from 'react'
import { Button, Tag } from 'antd'
import hljs from 'highlight.js/lib/common'
import 'highlight.js/styles/github.css'
import { Icon } from '../Icon'
import { useAppStore } from '../../store/appStore'
import styles from './index.module.less'

/** 超过这个长度就关闭语法高亮，避免一次性解析百万级字符卡住界面 */
const HIGHLIGHT_LIMIT = 80_000

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** tab 上只显示文件名，完整路径放在 title 里 */
function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

export function CodePanel() {
  const tabs = useAppStore((state) => state.tabs)
  const activePath = useAppStore((state) => state.activePath)
  const attachments = useAppStore((state) => state.attachments)
  const closeFile = useAppStore((state) => state.closeFile)
  const setActiveFile = useAppStore((state) => state.setActiveFile)

  const active = tabs.find((tab) => tab.path === activePath) ?? tabs[tabs.length - 1] ?? null
  const referenced = Boolean(active && attachments.some((file) => file.path === active.path))

  const html = useMemo(() => {
    if (!active) return ''
    if (active.language === 'text' || active.content.length > HIGHLIGHT_LIMIT) {
      return escapeHtml(active.content)
    }
    try {
      return hljs.highlight(active.content, {
        language: active.language,
        ignoreIllegals: true
      }).value
    } catch {
      return escapeHtml(active.content)
    }
  }, [active])

  const referenceFile = (): void => {
    if (!active || referenced) return
    if (attachments.length >= 5) {
      useAppStore.setState({ notice: { type: 'error', text: '单轮最多引用 5 个文件' } })
      return
    }
    const { path, name, size } = active
    useAppStore.setState({ attachments: [...attachments, { path, name, size }] })
  }

  const lineCount = active ? active.content.split('\n').length : 0

  return (
    <section className={styles.panel}>
      <div className={styles.tabs}>
        {tabs.map((tab) => (
          <div
            key={tab.path}
            className={`${styles.tab} ${tab.path === active?.path ? styles.tabActive : ''}`}
            title={tab.path}
            onClick={() => setActiveFile(tab.path)}
          >
            <span className={styles.tabName}>{fileName(tab.path)}</span>
            <button
              className={styles.tabClose}
              title="关闭"
              onClick={(event) => {
                event.stopPropagation()
                closeFile(tab.path)
              }}
            >
              <Icon name="close" size={11} />
            </button>
          </div>
        ))}
      </div>

      {active && (
        <>
          <div className={styles.meta}>
            <span className={styles.path} title={active.path}>
              {active.path}
            </span>
            <span className={styles.metaInfo}>
              {active.size.toLocaleString()} 字节 · {lineCount.toLocaleString()} 行
            </span>
            {active.truncated && <Tag color="orange">仅预览前 256 KB</Tag>}
            <Button size="small" type="primary" disabled={referenced} onClick={referenceFile}>
              {referenced ? '已引用' : '引用到对话'}
            </Button>
          </div>
          <div className={styles.codeWrap}>
            <div className={styles.gutter} aria-hidden="true">
              {Array.from({ length: lineCount }, (_, index) => (
                <span key={index}>{index + 1}</span>
              ))}
            </div>
            <pre className={styles.code}>
              <code
                className={`hljs language-${active.language}`}
                dangerouslySetInnerHTML={{ __html: html }}
              />
            </pre>
          </div>
        </>
      )}
    </section>
  )
}
