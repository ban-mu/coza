import type {
  AgentRunEvent,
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
  type ReusedRun,
  cancelAgentRun,
  createBackgroundRun,
  ensureAgentSession,
  pollRunEvents,
  streamAgent,
  submitBackgroundToolResult
} from './agentStream'
import { WRITE_TOOLS, runLocalTool, toWriteRequest } from './localTools'
import { handleRunEvent } from './startChat'

/**
 * 带本地工具的对话入口（Agent 单步协议）。
 *
 * 与 startChat 的区别：
 *   - 服务端一次只推进一步，遇到本地工具就把 tool_request 发下来并结束流；
 *   - 这里执行完工具后用 tool-result 换一条新流继续，直到服务端 done。
 *
 * 改代码走两阶段：方案阶段只读，模型用 submit_code_plan 提交方案后本轮结束，
 * 用户确认后才开执行阶段（放开写工具），执行阶段走后台运行 + 事件重放，
 * 多文件改造不会把一条 HTTP 连接挂到超时。
 */

const FLUSH_INTERVAL = 32
const FLUSH_CHARS = 1200
/** 单轮对话内最多推进的步数，防止模型在工具之间来回打转 */
const MAX_STEPS = 8
/** 后台运行的轮询间隔；worker 侧本身是 1 秒一轮，再密没有意义 */
const POLL_INTERVAL = 500

interface PendingTool {
  callId: string
  name: string
  args: Record<string, unknown>
  /** 敏感工具需要用户确认后才执行 */
  requiresApproval: boolean
}

interface PendingCall {
  callId: string
  name: string
  requiresApproval?: boolean
}

/** 一轮对话的流式状态，SSE 与后台轮询共用同一份 */
interface RunState {
  uiRunId: string
  result: ChatResult
  buffer: string
  batch: ReturnType<typeof setTimeout> | undefined
  /** 服务端运行 ID，工具结果回传与取消都靠它 */
  serverRunId: string
  /** 后台运行的已读事件游标，避免重复回放 */
  eventSeq: number
  /** tool_request 下发的完整参数，按 callId 缓存 */
  pending: Map<string, PendingTool>
  /** 当前需要客户端执行的工具 */
  awaiting: PendingCall[]
  /** 模型提交的改动方案，非空表示要过方案闸门 */
  plan: string
  failure: AgentRequestError | null
  /** 只读工具在本次对话内只确认一次 */
  approvedReadOnly: Set<string>
  /** 方案阶段把上一步的工具结果作为下一条流的请求体 */
  toolResultBody: Record<string, unknown> | null
  /** 客户端提问 ID：同一条提问重发时服务端复用原运行，不重复执行 */
  clientMessageId: string
}

/** 工具结果压成单行并截断，只用于界面展示，不影响回传给模型的内容 */
function summarize(text: string): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > 160 ? flat.slice(0, 160) + '…' : flat
}

function flush(state: RunState): void {
  clearTimeout(state.batch)
  state.batch = undefined
  if (!state.buffer) return
  handleRunEvent({ type: 'run:delta', runId: state.uiRunId, text: state.buffer })
  state.buffer = ''
}

/** 直接追加文本（非模型输出的提示语），同样走缓冲以免和流式正文抢渲染 */
function appendText(state: RunState, text: string): void {
  state.result.content += text
  state.buffer += text
  flush(state)
}

function handleEvent(state: RunState, event: AgentRunEvent): void {
  switch (event.type) {
    case 'run:start':
      state.serverRunId = event.runId
      break
    case 'status':
      handleRunEvent({ type: 'run:status', runId: state.uiRunId, stage: event.stage })
      break
    case 'delta':
      if (!event.text) break
      state.buffer += event.text
      state.result.content += event.text
      if (state.buffer.length >= FLUSH_CHARS) flush(state)
      else state.batch ??= setTimeout(() => flush(state), FLUSH_INTERVAL)
      break
    case 'tool_call':
      // 服务端工具：先打 running，等 tool_result 再更新成 success
      handleRunEvent({
        type: 'run:tool',
        runId: state.uiRunId,
        callId: event.callId,
        name: event.name,
        args: typeof event.args === 'string' ? event.args : JSON.stringify(event.args ?? {}),
        status: 'running'
      })
      break
    case 'tool_result':
      handleRunEvent({
        type: 'run:tool',
        runId: state.uiRunId,
        callId: event.callId,
        name: event.name,
        args: '',
        status: 'success',
        preview: summarize(event.preview)
      })
      break
    case 'tool_request':
      state.pending.set(event.callId, {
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
        runId: state.uiRunId,
        callId: event.callId,
        name: event.name,
        args: '',
        status: 'running',
        preview: `等待你确认：${event.reason}`
      })
      break
    case 'plan_ready':
      state.plan = event.plan
      break
    case 'awaiting_tool':
      state.awaiting = event.pending
      break
    case 'metrics':
      state.result.metrics = {
        tokens: event.tokens,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        timeCost: event.timeCost
      }
      break
    case 'done':
      if (event.status === 'cancelled') state.result.status = 'aborted'
      break
    case 'error':
      state.failure = new AgentRequestError(RUN_ERRORS[event.code] ?? '生成失败，请稍后重试。')
      break
  }
}

/** 消费一条 SSE 流（方案阶段用，边出字边展示） */
async function streamOnce(
  state: RunState,
  path: string,
  body: unknown,
  signal: AbortSignal
): Promise<ReusedRun | null> {
  let reused: ReusedRun | null = null
  try {
    reused = await streamAgent(path, body, signal, (event) => handleEvent(state, event))
  } finally {
    flush(state)
  }
  if (state.failure !== null) throw state.failure
  return reused
}

/**
 * 消费一个后台运行（执行阶段用）。
 * 事件由 worker 落库，这里按 seq 游标补齐，连接断了也不丢进度。
 */
async function pollOnce(state: RunState, signal: AbortSignal): Promise<string> {
  try {
    const status = await pollRunEvents(
      state.serverRunId,
      state.eventSeq,
      signal,
      (event) => handleEvent(state, event),
      (seq) => {
        state.eventSeq = seq
      },
      POLL_INTERVAL
    )
    return status
  } finally {
    flush(state)
    if (state.failure !== null) {
      const failure = state.failure
      state.failure = null
      throw failure
    }
  }
}

/**
 * 敏感操作的人工审批。
 * 写工具先算 diff 再把 diff 塞进弹窗，用户看到实际改动才决定；拒绝则不落盘。
 */
async function approveTool(
  state: RunState,
  call: PendingTool
): Promise<{ approved?: boolean; error?: string }> {
  if (WRITE_TOOLS.has(call.name)) {
    const request = toWriteRequest(call.name, call.args)
    if (!request) return { error: `不支持的工具：${call.name}` }
    const preview = await window.coast.workspace.previewWrite(request)
    const approved = await window.coast.dialog.confirm({
      title: preview.created ? `是否允许新建 ${preview.path}？` : `是否允许修改 ${preview.path}？`,
      detail: `改动统计：+${preview.additions} -${preview.deletions}\n\n${preview.diff}`
    })
    return { approved }
  }

  if (!call.requiresApproval) return {}
  // 同一轮里反复读文件只确认一次，否则多步读代码会被同类弹窗打断
  if (state.approvedReadOnly.has(call.name)) return { approved: true }

  const approved = await window.coast.dialog.confirm({
    title: '是否允许执行该操作？',
    detail: `${call.name}\n${JSON.stringify(call.args ?? {}, null, 2)}`
  })
  if (approved) state.approvedReadOnly.add(call.name)
  return { approved }
}

/** 执行一个本地工具并把结果写成 tool-result 请求体 */
async function executeLocalTool(
  state: RunState,
  call: PendingTool
): Promise<Record<string, unknown>> {
  handleRunEvent({ type: 'run:status', runId: state.uiRunId, stage: 'working' })
  handleRunEvent({
    type: 'run:tool',
    runId: state.uiRunId,
    callId: call.callId,
    name: call.name,
    args: JSON.stringify(call.args ?? {}),
    status: 'running'
  })
  const startedAt = Date.now()

  let approved: boolean | undefined
  let output = ''
  let error = ''
  try {
    const decision = await approveTool(state, call)
    approved = decision.approved
    error = decision.error ?? ''
  } catch (approvalError) {
    // 校验失败（例如 old_string 不唯一）不必打扰用户，直接把原因交回模型重试
    error = approvalError instanceof Error ? approvalError.message : '参数校验失败'
  }

  const rejected = approved === false
  if (rejected) {
    error = '用户拒绝执行'
    handleRunEvent({
      type: 'run:tool',
      runId: state.uiRunId,
      callId: call.callId,
      name: call.name,
      args: '',
      status: 'error',
      error: '你拒绝了这次执行',
      durationMs: Date.now() - startedAt
    })
  } else if (!error) {
    try {
      output = await runLocalTool(call.name, call.args)
      handleRunEvent({
        type: 'run:tool',
        runId: state.uiRunId,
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
        runId: state.uiRunId,
        callId: call.callId,
        name: call.name,
        args: '',
        status: 'error',
        error,
        durationMs: Date.now() - startedAt
      })
    }
  } else {
    handleRunEvent({
      type: 'run:tool',
      runId: state.uiRunId,
      callId: call.callId,
      name: call.name,
      args: '',
      status: 'error',
      error,
      durationMs: Date.now() - startedAt
    })
  }

  const body: Record<string, unknown> = { call_id: call.callId, result: output, error }
  // 只有真正经过审批的调用才回传 approved，其余保持原协议不变
  if (approved !== undefined) body.approved = approved
  return body
}

function nextPending(state: RunState): PendingTool | null {
  const next = state.awaiting[0]
  if (!next) return null
  state.awaiting = state.awaiting.slice(1)
  return (
    state.pending.get(next.callId) ?? {
      callId: next.callId,
      name: next.name,
      args: {},
      requiresApproval: next.requiresApproval === true
    }
  )
}

/**
 * 执行阶段：后台运行 + 事件重放驱动。
 * 每一步结束（awaiting_tool）就本地执行工具、回传结果并重新排队，
 * 直到运行到达终态，或步数用尽。
 */
async function runExecutePhase(
  state: RunState,
  sessionId: string,
  signal: AbortSignal
): Promise<void> {
  state.eventSeq = 0
  const parentRunId = state.serverRunId
  const message = '按上面确认的改动方案执行。'
  const created = await createBackgroundRun(sessionId, {
    message,
    use_rag: false,
    memory: '',
    mode: 'execute',
    background: true,
    // 派生键：同一条提问的执行阶段与方案阶段是两个运行，但都能追溯回同一条提问
    client_message_id: `${state.clientMessageId}:execute`,
    parent_run_id: parentRunId || undefined
  })
  state.serverRunId = created.runId
  if (created.reused) {
    appendText(state, '\n\n（该方案已执行过，复用上次结果，没有重复改动文件。）\n')
  }

  for (let step = 0; step < MAX_STEPS; step += 1) {
    // 注意：这里不清空 awaiting —— 同一轮可能下发多个工具调用，
    // 回传一个之后运行仍是 awaiting_tool，剩下的要接着在本地下执行。
    const status = await pollOnce(state, signal)
    if (status !== 'awaiting_tool') return

    const call = nextPending(state)
    if (!call) return
    const body = await executeLocalTool(state, call)
    await submitBackgroundToolResult(state.serverRunId, { ...body, background: true })
  }
}

/** 方案阶段：只读，模型提交方案后由调用方过闸门 */
async function runPlanPhase(
  state: RunState,
  sessionId: string,
  request: AgentRunRequest,
  signal: AbortSignal
): Promise<void> {
  for (let step = 0; step < MAX_STEPS; step += 1) {
    state.awaiting = []
    const withToolResult = state.toolResultBody !== null
    const reused = await streamOnce(
      state,
      withToolResult ? api.agent.toolResult(state.serverRunId) : api.agent.createRun(sessionId),
      withToolResult ? state.toolResultBody : request,
      signal
    )
    if (reused) {
      // 同一条提问已经执行过：服务端复用了原运行，这里按游标把事件从头重放接上进度
      state.serverRunId = reused.runId
      state.eventSeq = 0
      const status = await pollOnce(state, signal)
      if (status !== 'awaiting_tool') return
    }
    if (!state.awaiting.length) return

    const call = nextPending(state)
    if (!call) return
    state.toolResultBody = await executeLocalTool(state, call)
    // 服务端会把剩余的 pending 在下一条流开头再推回来，所以这里一次只回传一个
  }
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
      memory: prepared.request.memory,
      mode: 'plan',
      // 复用提问 ID：重试同一条提问时服务端直接复用原运行，不重复执行
      client_message_id: prepared.request.client_message_id
    }

    const runState: RunState = {
      uiRunId: runId,
      result,
      buffer: '',
      batch: undefined,
      serverRunId: '',
      eventSeq: 0,
      pending: new Map(),
      awaiting: [],
      plan: '',
      failure: null,
      approvedReadOnly: new Set(),
      toolResultBody: null,
      clientMessageId: prepared.request.client_message_id
    }

    // 用户点停止 / 超时时，同步通知服务端取消，避免继续消耗 token
    const timer = setTimeout(() => controller.abort('timeout'), prepared.timeoutMs)
    controller.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        cancelAgentRun(runState.serverRunId)
      },
      { once: true }
    )

    try {
      // ---------- 阶段一：只读出方案 ----------
      await runPlanPhase(runState, prepared.session.id, request, controller.signal)

      // ---------- 方案闸门：用户确认后才放开写工具 ----------
      if (runState.plan) {
        const approved = await window.coast.dialog.confirm({
          title: '是否按上述改动方案执行？',
          detail: runState.plan
        })
        if (approved) {
          appendText(runState, '\n\n---\n\n已确认方案，开始执行改动。\n\n')
          await runExecutePhase(runState, prepared.session.id, controller.signal)
        } else {
          appendText(runState, '\n\n---\n\n已暂缓执行，本次没有修改任何文件。\n')
        }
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
