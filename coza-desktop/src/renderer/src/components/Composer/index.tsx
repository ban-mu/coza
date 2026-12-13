import { ASSISTANT_INPUT_LIMIT } from '@shared/types'
import { Icon } from '../Icon'
import { useAppStore } from '@/store/appStore'
import { startChat } from '@/tool/startChat'
import { startAgentChat } from '@/tool/startAgentChat'
import styles from './index.module.less'

export function Composer({ variant = 'chat' }: { variant?: 'hero' | 'chat' }) {
  const text = useAppStore((state) => state.draft)
  const runStage = useAppStore((state) => state.run?.stage)
  const workspaceRoot = useAppStore((state) => state.activeSession?.workspaceRoot ?? state.settings?.workspaceRoot)
  const useKnowledgeBase = useAppStore((state) => state.settings?.useKnowledgeBase ?? true)
  const localTools = useAppStore((state) => state.settings?.localTools ?? false)
  const attachments = useAppStore((state) => state.attachments)
  const pickWorkspace = useAppStore((state) => state.pickWorkspace)
  const patchSettings = useAppStore((state) => state.patchSettings)
  const workspaceName = workspaceRoot?.split(/[\\/]/).filter(Boolean).pop()
  const tooLong = text.length > ASSISTANT_INPUT_LIMIT
  const submit = () => {
    if (!text.trim() || tooLong) return
    // 本地工具模式走 Agent 单步协议：服务端下工具请求，桌面端执行后回传续跑
    if (localTools) void startAgentChat({ text })
    else void startChat({ text })
  }
  const stop = () => {
    const { run } = useAppStore.getState()
    if (!run || run.stage === 'sending' || run.stage === 'stopping') return
    useAppStore.setState({ run: { ...run, stage: 'stopping' } })
    run.controller.abort()
  }

  return (
    <div className={`${styles.composer} ${variant === 'hero' ? styles.hero : ''}`}>
      {attachments.length > 0 && (
        <div className={styles.attachments}>
          {attachments.map((file) => (
            <span className={styles.attachment} key={file.path} title={file.path}>
              <Icon name="file" size={12} />
              <span className={styles.attachmentName}>{file.name}</span>
              <button
                className={styles.attachmentRemove}
                title="移除引用"
                onClick={() => useAppStore.setState((state) => ({
                  attachments: state.attachments.filter((item) => item.path !== file.path)
                }))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        className={styles.input}
        value={text}
        rows={variant === 'hero' ? 2 : 1}
        aria-label="发送给 Coast 助手的消息"
        placeholder="输入问题，Enter 发送，Shift+Enter 换行"
        onChange={(event) => useAppStore.setState({ draft: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault()
            submit()
          }
        }}
      />
      {text.length > 4000 && (
        <div className={styles.longHint} role={tooLong ? 'alert' : undefined}>
          {tooLong ? '消息最多 20 万字符' : `共 ${text.length.toLocaleString()} 字符`}
        </div>
      )}
      <div className={styles.row}>
        <button
          className={`${styles.kbToggle} ${useKnowledgeBase ? styles.kbOn : ''}`}
          aria-pressed={useKnowledgeBase}
          title={useKnowledgeBase ? '当前会检索知识库并允许工具调用，点击关闭' : '当前直接对话，点击开启知识库'}
          onClick={() => void patchSettings({ useKnowledgeBase: !useKnowledgeBase })}
        >
          知识库 {useKnowledgeBase ? '开' : '关'}
        </button>
        <button
          className={`${styles.kbToggle} ${localTools ? styles.kbOn : ''}`}
          aria-pressed={localTools}
          disabled={!workspaceRoot}
          title={
            workspaceRoot
              ? localTools
                ? '当前允许模型读取本地工作区（列目录/读文件/搜索），点击关闭'
                : '开启后模型可调用本地工具读取工作区文件'
              : '请先选择主工作区再开启本地工具'
          }
          onClick={() => void patchSettings({ localTools: !localTools })}
        >
          本地工具 {localTools ? '开' : '关'}
        </button>
        {runStage ? (
          <button
            className={`${styles.sendBtn} ${styles.stop}`}
            aria-label="停止生成"
            title="停止生成"
            disabled={runStage === 'sending' || runStage === 'stopping'}
            onClick={stop}
          >
            <Icon name="stop" size={13} />
          </button>
        ) : (
          <button className={styles.sendBtn} aria-label="发送" title="发送" disabled={!text.trim() || tooLong} onClick={submit}>
            <Icon name="send" size={16} />
          </button>
        )}
      </div>
      {variant === 'hero' && (
        <div className={styles.meta}>
          <button className={styles.metaBtn} onClick={() => void pickWorkspace()}>
            <Icon name="folder" size={13} />
            <span className={styles.metaText}>{workspaceName ?? '选择主工作区'}</span>
          </button>
        </div>
      )}
    </div>
  )
}
