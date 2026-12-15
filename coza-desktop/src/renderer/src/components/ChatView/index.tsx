import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ChatMessage } from '@shared/types'
import { useSmoothText } from '@/tool/useSmoothText'
import { useAppStore } from '@/store/appStore'
import { startChat } from '@/tool/startChat'
import { Composer } from '../Composer'
import { Icon } from '../Icon'
import { RichText } from '../RichText'
import styles from './index.module.less'

const STAGE_LABELS = {
  sending: '正在发送…',
  preparing: '正在准备上下文…',
  generating: '正在生成…',
  working: '正在使用工具…',
  reconnecting: '网络波动，正在重连…',
  stopping: '正在停止…'
}

/** 工具名是给模型看的，界面展示用中文，未登记的新工具回退成原始名字 */
const TOOL_LABELS: Record<string, string> = {
  list_workspace_dir: '列目录',
  read_workspace_file: '读文件',
  search_workspace: '搜索工作区'
}

const MessageRow = memo(function MessageRow({ message }: { message: ChatMessage }) {
  const metrics = message.metrics
  const [copyLabel, setCopyLabel] = useState('复制回复')
  if (message.role === 'user') {
    return (
      <div className={styles.userRow}>
        <div className={styles.userBubble}>
          {message.content}
          {message.attachments && message.attachments.length > 0 && (
            <div className={styles.userFiles}>
              {message.attachments.map((file) => (
                <span className={styles.userFile} key={file.path} title={file.path}>
                  <Icon name="file" size={11} />
                  {file.name}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className={styles.assistantRow}>
      <div className={styles.roleLine}>
        <Icon name="spark" size={13} />
        Coast
        {message.status === 'aborted' && <span>已停止</span>}
        {message.status === 'error' && <span>未完成</span>}
      </div>
      {message.content && <div className={styles.content}><RichText text={message.content} /></div>}
      {message.error && <div className={styles.errorText} role="status">{message.error}</div>}
      {metrics && <div className={styles.metrics}>
        {metrics.tokens.toLocaleString()} Token · {metrics.timeCost.toFixed(2)} 秒
      </div>}
      {message.content && (
        <button className={styles.action} onClick={async () => {
          try {
            await navigator.clipboard.writeText(message.content)
            setCopyLabel('已复制')
          } catch {
            setCopyLabel('复制失败，请选中文本复制')
          }
        }}>{copyLabel}</button>
      )}
    </div>
  )
})

export function ChatView() {
  const session = useAppStore((state) => state.activeSession)
  const runId = useAppStore((state) => state.run?.id)
  const run = useAppStore((state) => {
    const run = state.run
    return run && (run.sessionId === null || run.sessionId === state.activeSession?.id) ? run : null
  })
  // 网络到达的文本 → 平滑显示文本；run.id 变化时从头播放
  const display = useSmoothText(run?.text ?? '', Boolean(run), run?.id)
  const [now, setNow] = useState(() => Date.now())
  const scrollRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const messages = session?.messages ?? []
  const lastMessage = messages[messages.length - 1]
  const canRetry = lastMessage && (lastMessage.role === 'user' ||
    lastMessage.status === 'error' || lastMessage.status === 'aborted')

  const running = Boolean(run)
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [running, runId])

  function jumpToBottom(): void {
    const node = scrollRef.current
    if (!node) return
    follow.current = true
    node.scrollTop = node.scrollHeight
    setShowJump(false)
  }

  useLayoutEffect(jumpToBottom, [session?.id])
  useLayoutEffect(() => {
    const node = scrollRef.current
    if (node && follow.current) node.scrollTop = node.scrollHeight
  }, [session?.messages, run?.stage, display])

  const elapsed = run ? Math.max(0, (now - run.startedAt) / 1000) : 0
  const ttft = run?.firstTokenAt ? Math.max(0, (run.firstTokenAt - run.startedAt) / 1000) : null
  const speed = run && elapsed > 0.2 ? run.text.length / elapsed : 0

  return (
    <div className={styles.chat}>
      <div className={styles.scroll} ref={scrollRef} onScroll={(event) => {
        const node = event.currentTarget
        const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= 56
        follow.current = nearBottom
        setShowJump(!nearBottom)
      }}>
        <div className={styles.thread}>
          {messages.map((message) => <MessageRow key={message.id} message={message} />)}
          {run && (
            <div className={styles.assistantRow}>
              <div className={styles.roleLine}>
                <Icon name="spark" size={13} />
                Coast
                <span className={styles.liveBar} role="status">
                  <span className={styles.liveDot} />
                  <span>{STAGE_LABELS[run.stage]}</span>
                  {run.text.length > 0 && <span>{run.text.length.toLocaleString()} 字</span>}
                  {ttft !== null && <span>首字 {ttft.toFixed(2)}s</span>}
                  {speed > 0 && <span>{speed.toFixed(0)} 字/秒</span>}
                </span>
              </div>
              {run.tools.length > 0 && (
                <div className={styles.tools}>
                  {run.tools.map((tool) => (
                    <div className={styles.toolRow} key={tool.callId}>
                      <div
                        className={`${styles.toolChip} ${styles[`tool_${tool.status}`]}`}
                        title={tool.args || tool.name}
                      >
                        <Icon
                          name={tool.status === 'success' ? 'check' : tool.status === 'error' ? 'close' : 'cpu'}
                          size={11}
                        />
                        <span className={styles.toolName}>{TOOL_LABELS[tool.name] ?? tool.name}</span>
                        <span className={styles.toolState}>
                          {tool.status === 'running'
                            ? '执行中…'
                            : tool.status === 'error'
                              ? '失败'
                              : tool.durationMs !== undefined
                                ? `${tool.durationMs}ms`
                                : '完成'}
                        </span>
                      </div>
                      {tool.status === 'success' && tool.preview && (
                        <div className={styles.toolPreview} title={tool.preview}>
                          {tool.preview}
                        </div>
                      )}
                      {tool.status === 'error' && tool.error && (
                        <div className={styles.toolError} role="status">
                          {tool.error}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {display && <div className={styles.content}><RichText text={display} streaming /></div>}
              {display && (
                <button
                  className={styles.action}
                  onClick={() => void navigator.clipboard.writeText(display).catch(() => {})}
                >
                  复制已生成
                </button>
              )}
            </div>
          )}
          {!run && canRetry && (
            <button className={styles.action} disabled={Boolean(runId)} onClick={() => void startChat({ retry: true })}>
              重试本轮
            </button>
          )}
        </div>
      </div>
      <div className={styles.dock}>
        {showJump && <button className={styles.jump} onClick={jumpToBottom}>回到最新回复 ↓</button>}
        <div className={styles.dockInner}><Composer /></div>
      </div>
    </div>
  )
}
