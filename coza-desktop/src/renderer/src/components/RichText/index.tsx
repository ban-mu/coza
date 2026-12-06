import { memo, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { parseMarkdownBlocks } from '../../lib/streamingMarkdown'
import styles from '../ChatView/index.module.less'

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`)/g

function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let lastIndex = 0
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0
    if (index > lastIndex) nodes.push(text.slice(lastIndex, index))
    const token = match[0]
    nodes.push(
      token.startsWith('**') ? (
        <strong key={index}>{token.slice(2, -2)}</strong>
      ) : (
        <code key={index} className={styles.inlineCode}>
          {token.slice(1, -1)}
        </code>
      )
    )
    lastIndex = index + token.length
  }
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex))
  return nodes
}

const HeadingBlock = memo(function HeadingBlock({ level, text }: { level: number; text: string }) {
  const Tag = ('h' + Math.min(Math.max(level, 1), 6)) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  return <Tag className={styles.heading}>{renderInline(text)}</Tag>
})

const ParagraphBlock = memo(function ParagraphBlock({
  text,
  complete
}: {
  text: string
  complete: boolean
}) {
  return (
    <p className={styles.paragraph}>
      {complete ? renderInline(text) : text}
    </p>
  )
})

const ListBlock = memo(function ListBlock({
  ordered,
  items
}: {
  ordered: boolean
  items: string[]
}) {
  const Tag = ordered ? 'ol' : 'ul'
  return (
    <Tag className={styles.list}>
      {items.map((item, index) => (
        <li key={index}>{renderInline(item)}</li>
      ))}
    </Tag>
  )
})

const QuoteBlock = memo(function QuoteBlock({ text }: { text: string }) {
  return <blockquote className={styles.quote}>{renderInline(text)}</blockquote>
})

const CodeBlock = memo(function CodeBlock({
  text,
  language
}: {
  text: string
  language: string
}) {
  const [label, setLabel] = useState('复制')
  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeHead}>
        <span>{language || 'text'}</span>
        <button
          className={styles.copyCode}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text)
              setLabel('已复制')
            } catch {
              setLabel('复制失败')
            }
            setTimeout(() => setLabel('复制'), 1600)
          }}
        >
          {label}
        </button>
      </div>
      <pre className={styles.code}>
        <code>{text}</code>
      </pre>
    </div>
  )
})

/**
 * 流式 Markdown 渲染入口。
 * 每次增量只解析一次文本，但每个块单独 memo：已完成的块 props 不变，不会重渲染。
 */
export const RichText = memo(function RichText({
  text,
  streaming = false
}: {
  text: string
  streaming?: boolean
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text, streaming), [text, streaming])
  return (
    <>
      {blocks.map((block) => {
        switch (block.kind) {
          case 'heading':
            return <HeadingBlock key={block.key} level={block.level} text={block.text} />
          case 'paragraph':
            return (
              <ParagraphBlock key={block.key} text={block.text} complete={block.complete} />
            )
          case 'code':
            return <CodeBlock key={block.key} text={block.text} language={block.language} />
          case 'list':
            return <ListBlock key={block.key} ordered={block.ordered} items={block.items} />
          case 'quote':
            return <QuoteBlock key={block.key} text={block.text} />
          case 'rule':
            return <hr key={block.key} className={styles.rule} />
        }
      })}
    </>
  )
})
