import type {
  AgentEvent,
  ChatMessage,
  ChatResult,
  PreparedChat,
  RunToolTrace,
  SendPayload,
  Session
} from '@shared/types'
import { AssistantRequestError, streamAssistant } from './assistantStream'
import { useAppStore } from '@/store/appStore'

const FLUSH_INTERVAL = 32
const FLUSH_CHARS = 1200
const STREAM_ATTEMPTS = 3

function wait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function runAssistant(
  runId: string,
  prepared: PreparedChat,
  controller: AbortController,
  emit: (event: AgentEvent) => void
): Promise<ChatResult> {
  const { signal } = controller
  const result: ChatResult = {
    sessionId: prepared.session.id,
    questionId: prepared.questionId,
    content: '',
    status: 'done'
  }
  let pending = ''
  let batch: ReturnType<typeof setTimeout> | undefined
  const flush = (): void => {
    clearTimeout(batch)
    batch = undefined
    if (!pending) return
    emit({ type: 'run:delta', runId, text: pending })
    pending = ''
  }
  const timer = setTimeout(() => controller.abort('timeout'), prepared.timeoutMs)
  try {
    signal.throwIfAborted()
    for (let attempt = 1; ; attempt += 1) {
      try {
        await streamAssistant(prepared.request, signal, (event) => {
          switch (event.type) {
            case 'delta':
              if (!event.text) break
              pending += event.text
              result.content += event.text
              if (pending.length >= FLUSH_CHARS) flush()
              else batch ??= setTimeout(flush, FLUSH_INTERVAL)
              break
            case 'status':
              emit({ type: 'run:status', runId, stage: event.stage })
              break
            case 'tool':
              // 普通助手链路的工具在服务端已执行完，只回报结果，没有中间态
              emit({
                type: 'run:tool',
                runId,
                callId: `server-${event.name}`,
                name: event.name,
                args: event.args,
                status: 'success'
              })
              break
            case 'metrics':
              result.metrics = event.metrics
              break
          }
        })
        signal.throwIfAborted()
        break
      } catch (error) {
        const retryable = error instanceof AssistantRequestError && error.retryable
        if (!retryable || result.content || signal.aborted || attempt >= STREAM_ATTEMPTS) throw error
        result.metrics = undefined
        emit({ type: 'run:status', runId, stage: 'reconnecting' })
        await wait(600 * attempt, signal)
        emit({ type: 'run:status', runId, stage: 'preparing' })
      }
    }
  } catch (error) {
    if (signal.reason === 'timeout') {
      result.status = 'error'
      result.error = '生成超时。可以保留已收到的内容，或重试本轮。'
    } else if (signal.aborted) {
      result.status = 'aborted'
    } else {
      result.status = 'error'
      result.error = error instanceof Error ? error.message : '回复连接中断，请重试。'
    }
  } finally {
    clearTimeout(timer)
    flush()
  }
  return result
}

/** “读取 finance.js”“打开 src/main.ts 解释一下” 这类快捷指令 */
const READ_COMMAND =
  /^(?:请|帮我|麻烦)?\s*(?:读取|打开|查看|看一下|read|open)\s*(?:根目录下?的?|项目里的?|当前目录的?)?\s*[`"']?([^\s`"'，。；、]+)[`"']?\s*([\s\S]*)$/i

function parseReadCommand(text: string): { path: string; rest: string } | null {
  const match = READ_COMMAND.exec(text.trim())
  if (!match) return null
  const path = match[1].replace(/[，。；、]+$/, '').replace(/文件$/, '')
  // 只把像文件路径的片段当路径，避免“读取当前项目逻辑”被误判
  if (!/[\\/]|\.[a-z0-9]{1,10}$/i.test(path)) return null
  const rest = (match[2] ?? '').trim().replace(/^文件\s*/, '').replace(/^[，。；、\s]+/, '')
  return { path, rest }
}

export function handleRunEvent(event: AgentEvent): void {
  const { getState: get, setState: set } = useAppStore
  const state = get()
  const run = state.run
  if (state.authStatus !== 'authenticated' || run?.id !== event.runId) return
  switch (event.type) {
    case 'run:start':
      set({
        run: { ...run, sessionId: event.session.id, stage: 'preparing' },
        activeSession: state.activeSession?.id === event.session.id ? event.session : state.activeSession
      })
      break
    case 'run:status':
      if (run.stage !== 'stopping') set({ run: { ...run, stage: event.stage } })
      break
    case 'run:delta':
      set({
        run: {
          ...run,
          text: run.text + event.text,
          firstTokenAt: run.firstTokenAt ?? (event.text ? Date.now() : null)
        }
      })
      break
    case 'run:tool': {
      // 同一次调用会先后收到 running / success / error，按 callId 原地更新而不是追加
      const tools = run.tools.slice()
      const index = tools.findIndex((tool) => tool.callId === event.callId)
      const trace: RunToolTrace = {
        callId: event.callId,
        name: event.name,
        args: event.args,
        status: event.status,
        preview: event.preview,
        error: event.error,
        durationMs: event.durationMs
      }
      if (index >= 0) {
        const prev = tools[index]
        tools[index] = {
          ...prev,
          status: trace.status,
          args: trace.args || prev.args,
          preview: trace.preview ?? prev.preview,
          error: trace.error ?? prev.error,
          durationMs: trace.durationMs ?? prev.durationMs
        }
      } else {
        tools.push(trace)
      }
      set({ run: { ...run, tools: tools.slice(-8) } })
      break
    }
    case 'run:end':
      set({
        run: null,
        activeSession: state.activeSession?.id === event.session.id ? event.session : state.activeSession,
        notice: event.persistenceError ? { type: 'error', text: event.persistenceError } : state.notice
      })
      void state.refreshSessions()
      break
  }
}

export async function startChat(input: { text: string } | { retry: true }): Promise<void> {
  const { getState: get, setState: set } = useAppStore
  if ('text' in input && !input.text.trim()) return
  const state = get()
  if (state.run || state.authStatus !== 'authenticated') return
  const id = crypto.randomUUID()
  const controller = new AbortController()
  const { attachments, sessionRevision, draft } = state
  let session = state.activeSession
  const sentDraft = 'text' in input && input.text === draft ? draft : ''
  const run = {
    id,
    controller,
    stage: 'sending' as const,
    text: '',
    startedAt: Date.now(),
    firstTokenAt: null,
    tools: []
  }
  set({
    run: { ...run, sessionId: session?.id ?? null },
    draft: sentDraft ? '' : draft,
    notice: null
  })
  try {
    let question = 'text' in input ? input.text : ''
    let files = attachments
    const command = parseReadCommand(question)
    if (command) {
      const file = await window.coast.workspace.readFile(command.path)
      if (get().run?.id !== id) return
      if (!files.some((item) => item.path === file.path)) {
        if (files.length >= 5) throw new Error('单轮最多引用 5 个文件')
        files = [...files, { path: file.path, name: file.name, size: file.size }]
      }
      question = command.rest || `请解释文件 ${file.name} 的主要内容、结构和关键逻辑。`
    }
    if (!session) {
      session = await window.coast.sessions.create()
      if (get().run?.id !== id) return
      if (sessionRevision === get().sessionRevision) set({ activeSession: session })
      set({ run: { ...run, sessionId: session.id } })
    }
    const payload: SendPayload = 'text' in input
      ? {
          text: question,
          sessionId: session.id,
          files
        }
      : { retry: true, sessionId: session.id }
    const prepared = await window.coast.chat.prepare(payload)
    if (get().run?.id !== id) return
    if ('text' in input && get().attachments === attachments) {
      set({ attachments: [] })
    }
    handleRunEvent({ type: 'run:start', runId: id, session: prepared.session })
    const result = await runAssistant(id, prepared, controller, handleRunEvent)
    let completed: Session | null
    let persistenceError: string | undefined
    try {
      completed = await window.coast.chat.complete(result)
    } catch {
      const reply: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        createdAt: Date.now(),
        content: result.content,
        status: result.status,
        error: result.error,
        metrics: result.metrics
      }
      completed = { ...prepared.session, messages: [...prepared.session.messages, reply] }
      persistenceError = '这轮回复未能保存到磁盘，关闭应用前可以先复制内容。'
    }
    if (!completed) {
      if (get().run?.id === id) set({ run: null })
      return
    }
    handleRunEvent({ type: 'run:end', runId: id, session: completed, persistenceError })
  } catch (error) {
    if (get().run?.id !== id) return
    set({
      run: null,
      draft: get().draft || sentDraft,
      notice: { type: 'error', text: error instanceof Error ? error.message : '消息发送失败。' }
    })
  }
}
