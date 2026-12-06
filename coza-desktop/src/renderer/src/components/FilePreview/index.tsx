import { useMemo } from 'react'
import { Button, Drawer, Tag } from 'antd'
import hljs from 'highlight.js/lib/common'
import 'highlight.js/styles/github.css'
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

export function FilePreview() {
  const preview = useAppStore((state) => state.preview)
  const closePreview = useAppStore((state) => state.closePreview)
  const referencePreview = useAppStore((state) => state.referencePreview)
  const attachments = useAppStore((state) => state.attachments)

  const html = useMemo(() => {
    if (!preview) return ''
    if (preview.language === 'text' || preview.content.length > HIGHLIGHT_LIMIT) {
      return escapeHtml(preview.content)
    }
    try {
      return hljs.highlight(preview.content, {
        language: preview.language,
        ignoreIllegals: true
      }).value
    } catch {
      return escapeHtml(preview.content)
    }
  }, [preview])

  const lineCount = preview ? preview.content.split('\n').length : 0

  return (
    <Drawer
      open={Boolean(preview)}
      onClose={closePreview}
      placement="right"
      width="min(760px, 62vw)"
      title={
        <div className={styles.title}>
          <span className={styles.path} title={preview?.path}>
            {preview?.path}
          </span>
          {preview && <Tag className={styles.tag}>{preview.language}</Tag>}
        </div>
      }
      extra={
        <Button
          size="small"
          type="primary"
          disabled={!preview || attachments.some((file) => file.path === preview.path)}
          onClick={referencePreview}
        >
          {preview && attachments.some((file) => file.path === preview.path) ? '已引用' : '引用到对话'}
        </Button>
      }
      styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0 } }}
    >
      {preview && (
        <>
          <div className={styles.meta}>
            <span>{preview.size.toLocaleString()} 字节</span>
            <span>{lineCount.toLocaleString()} 行</span>
            {preview.truncated && <Tag color="orange">仅预览前 256 KB</Tag>}
          </div>
          <div className={styles.codeWrap}>
            <div className={styles.gutter} aria-hidden="true">
              {Array.from({ length: lineCount }, (_, index) => (
                <span key={index}>{index + 1}</span>
              ))}
            </div>
            <pre className={styles.code}>
              <code
                className={`hljs language-${preview.language}`}
                dangerouslySetInnerHTML={{ __html: html }}
              />
            </pre>
          </div>
        </>
      )}
    </Drawer>
  )
}
