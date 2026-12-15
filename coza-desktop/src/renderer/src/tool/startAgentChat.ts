import type {
  AgentRunRequest,
  ChatMessage,
  ChatResult,
  SendPayload,
  Session
} from '@shared/types'
import { api } from '@/api/api.js'
import { useAppStore } from '@/store/appStore'
import {
  AgentRequestError,
  RUN_ERRORS,
  cancelAgentRun,
  ensureAgentSession,
  streamAgent
} from './agentStream'
import { runLocalTool } from './localTools'
import { handleRunEvent } from './startChat'

/**
 * 带本地工具的对话入口（Agent 单步协议）。
 *
 * 与 startChat 的区别：
 *   - 服务端一次只推进一步，遇到本地工具就把 tool_request 发下来并结束流；
 *   - 这里执行完工具后用 tool-result 换一条新流继续，直到服务端 done。
 *
 * 主进程负责真正的文件读取与安全校验，渲染层只做转发。
 */

const FLUSH_INTERVAL = 32
const FLUSH_CHARS = 1200
/** 单轮对话内最多推进的步数，防止模型在工具之间来回打转 */
const MAX_STEPS = 8

interface PendingTool {
  callId: string
  name: string
  args: Record<string, unknown>
  /** 敏感工具需要用户确认后才执行 */
  requiresApproval: boolean
}

interface StreamOutcome {
  status: 'done' | 'awaiting_tool'
  awaiting: Array<{ callId: string; name: string; requiresApproval?: boolean }>
}

/** 工具结果压成单行并截断，只用于界面展示，不影响回传给模型的内容 */
function summarize(text: string): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > 160 ? flat.slice(0, 160) + '…' : flat
}

/**
 * 消费一条 Agent 流。
 * @returns done：本轮结束；awaiting_tool：需要执行本地工具后回传
 */
async function streamOnce(
  path: string,
  body: unknown,
  uiRunId: string,
  controller: AbortController,
  result: ChatResult,
  onToolRequest: (call: PendingTool) => void,
  onServerRunId: (runId: string) => void
): Promise<StreamOutcome> {
  let outcome: StreamOutcome = { status: 'done', awaiting: [] }
  let failure: AgentRequestError | null = null
  let buffer = ''
  let batch: ReturnType<typeof setTimeout> | undefined

  const flush = (): void => {
    clearTimeout(batch)
    batch = undefined
    if (!buffer) return
    handleRunEvent({ type: 'run:delta', runId: uiRunId, text: buffer })
    buffer = ''
  }

  try {
    await streamAgent(path, body, controller.signal, (event) => {
      switch (event.type) {
        case 'run:start':
          onServerRunId(event.runId)
          break
        case 'status':
          handleRunEvent({ type: 'run:status', runId: uiRunId, stage: event.stage })
          break
        case 'delta':
          if (!event.text) break
          buffer += event.text
          result.content += event.text
          if (buffer.length >= FLUSH_CHARS) flush()
          else batch ??= setTimeout(flush, FLUSH_INTERVAL)
          break
        case 'tool_call':
          // 服务端工具：先打 running，等 tool_result 再更新成 success
          handleRunEvent({
            type: 'run:tool',
            runId: uiRunId,
            callId: event.callId,
            name: event.name,
            args: typeof event.args === 'string' ? event.args : JSON.stringify(event.args ?? {}),
            status: 'running'
          })
          break
        case 'tool_result':
          handleRunEvent({
            type: 'run:tool',
            runId: uiRunId,
            callId: event.callId,
            name: event.name,
            args: '',
            status: 'success',
            preview: summarize(event.preview)
          })
          break
        case 'tool_request':
          onToolRequest({
            callId: event.callId,
            name: event.name,
            args: event.args ?? {},
            requiresApproval: event.requiresApproval === true
          })
          break
        case 'approval_request':
          // 敏感操作：把审批理由挂到同一条工具轨迹上，界面显示「等待确认」
          handleRunEvent({
            type: 'run:tool',
            runId: uiRunId,
            callId: event.callId,
            name: event.name,
            args: '',
            status: 'running',
            preview: `等待你确认：${event.reason}`
          })
          break
        case 'awaiting_tool':
          outcome = { status: 'awaiting_tool', awaiting: event.pending }
          break
        case 'metrics':
          result.metrics = {
            tokens: event.tokens,
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            timeCost: event.timeCost
          }
          break
        case 'done':
          outcome = { status: 'done', awaiting: [] }
          break
        case 'error':
          failure = new AgentRequestError(RUN_ERRORS[event.code] ?? '生成失败，请稍后重试。')
          break
      }
    })
  } finally {
    flush()
  }
  if (failure !== null) throw failure
  return outcome
}

export async function startAgentChat(input: { text: string }): Promise<void> {
  const { getState: get, setState: set } = useAppStore
  const text = input.text.trim()
  if (!text) return
  const state = get()
  if (state.run || state.authStatus !== 'authenticated') return

  const workspaceRoot = state.activeSession?.workspaceRoot ?? state.settings?.workspaceRoot
  if (!workspaceRoot) {
    set({ notice: { type: 'error', text: '本地工具需要先选择主工作区，模型才能读取文件。' } })
    return
  }

  const runId = crypto.randomUUID()
  const controller = new AbortController()
  const { attachments, sessionRevision } = state
  const sentDraft = state.draft === input.text ? state.draft : ''
  let session = state.activeSession

  set({
    run: {
      id: runId,
      controller,
      sessionId: session?.id ?? null,
      stage: 'sending',
      text: '',
      startedAt: Date.now(),
      firstTokenAt: null,
      tools: []
    },
    draft: sentDraft ? '' : state.draft,
    notice: null
  })

  try {
    if (!session) {
      session = await window.coast.sessions.create()
      if (get().run?.id !== runId) return
      if (sessionRevision === get().sessionRevision) set({ activeSession: session })
      set({ run: { ...get().run!, sessionId: session.id } })
    }

    const payload: SendPayload = { text, sessionId: session.id, files: attachments }
    const prepared = await window.coast.chat.prepare(payload)
    if (get().run?.id !== runId) return
    if (get().attachments === attachments) set({ attachments: [] })

    handleRunEvent({ type: 'run:start', runId, session: prepared.session })

    // 服务端会话按本地 ID upsert，工具记录与历史都落在同一个会话上
    await ensureAgentSession(prepared.session.id, prepared.session.title)
    if (get().run?.id !== runId) return

    const result: ChatResult = {
      sessionId: prepared.session.id,
      questionId: prepared.questionId,
      content: '',
      status: 'done'
    }

    const request: AgentRunRequest = {
      message: prepared.request.message,
      use_rag: prepared.request.use_rag,
      memory: prepared.request.memory
    }

    // 用户点停止 / 超时时，同步通知服务端取消，避免继续消耗 token
    let serverRunId = ''
    const timer = setTimeout(() => controller.abort('timeout'), prepared.timeoutMs)
    controller.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        cancelAgentRun(serverRunId)
      },
      { once: true }
    )

    try {
      let path = api.agent.createRun(prepared.session.id)
      let body: unknown = request

      // 工具参数只在 tool_request 事件里下发一次，这里按 callId 缓存；
      // 断线恢复时服务端只回 callId/name，届时 args 为空，工具会自行报错而不会死循环。
      const toolArgs = new Map<string, PendingTool>()

      for (let step = 0; step < MAX_STEPS; step += 1) {
        const outcome = await streamOnce(
          path,
          body,
          runId,
          controller,
          result,
          (call) => toolArgs.set(call.callId, call),
          (id) => {
            serverRunId = id
          }
        )
        if (outcome.status !== 'awaiting_tool' || !outcome.awaiting.length) break

        // 一次回传一个；服务端会把剩余的 pending 在下一条流开头再推回来
        const next = outcome.awaiting[0]
        const call = toolArgs.get(next.callId) ?? {
          callId: next.callId,
          name: next.name,
          args: {} as Record<string, unknown>,
          requiresApproval: next.requiresApproval === true
        }
        handleRunEvent({ type: 'run:status', runId, stage: 'working' })
        // 本地工具由客户端执行：先亮出 running，执行完再补 success / error
        handleRunEvent({
          type: 'run:tool',
          runId,
          callId: call.callId,
          name: call.name,
          args: JSON.stringify(call.args ?? {}),
          status: 'running'
        })
        const startedAt = Date.now()
        let output = ''
        let error = ''
        // 敏感工具（读文件 / 执行命令）先弹系统确认框，拒绝则不执行
        let approved: boolean | undefined
        if (call.requiresApproval) {
          approved = await window.coast.dialog.confirm({
            title: '是否允许执行该操作？',
            detail: `${call.name}\n${JSON.stringify(call.args ?? {}, null, 2)}`
          })
        }
        if (approved === false) {
          error = '用户拒绝执行'
          handleRunEvent({
            type: 'run:tool',
            runId,
            callId: call.callId,
            name: call.name,
            args: '',
            status: 'error',
            error: '你拒绝了这次执行',
            durationMs: Date.now() - startedAt
          })
        } else {
          try {
            output = await runLocalTool(call.name, call.args)
            handleRunEvent({
              type: 'run:tool',
              runId,
              callId: call.callId,
              name: call.name,
              args: '',
              status: 'success',
              preview: summarize(output),
              durationMs: Date.now() - startedAt
            })
          } catch (toolError) {
            error = toolError instanceof Error ? toolError.message : '工具执行失败'
            handleRunEvent({
              type: 'run:tool',
              runId,
              callId: call.callId,
              name: call.name,
              args: '',
              status: 'error',
              error,
              durationMs: Date.now() - startedAt
            })
          }
        }
        if (get().run?.id !== runId) return

        path = api.agent.toolResult(serverRunId)
        // 只有审批过的调用才回传 approved，其余保持原协议不变
        body =
          approved === undefined
            ? { call_id: call.callId, result: output, error }
            : { call_id: call.callId, result: output, error, approved }
      }
    } catch (error) {
      if (controller.signal.reason === 'timeout') {
        result.status = 'error'
        result.error = '生成超时。可以保留已收到的内容，或重试本轮。'
      } else if (controller.signal.aborted) {
        result.status = 'aborted'
      } else {
        result.status = 'error'
        result.error = error instanceof Error ? error.message : '回复连接中断，请重试。'
      }
    } finally {
      clearTimeout(timer)
    }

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
      if (get().run?.id === runId) set({ run: null })
      return
    }
    handleRunEvent({ type: 'run:end', runId, session: completed, persistenceError })
  } catch (error) {
    if (get().run?.id !== runId) return
    set({
      run: null,
      draft: get().draft || sentDraft,
      notice: { type: 'error', text: error instanceof Error ? error.message : '消息发送失败。' }
    })
  }
}
