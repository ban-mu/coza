import type { AgentRunEvent, AgentRunRequest } from '@shared/types'
import { GATEWAY_PREFIX } from '@shared/gateway'
import { api } from '@/api/api.js'
import { gatewayAuthorization, get, invalidateGatewayToken, post } from '@/api/request.js'
import { readFrames } from './assistantStream'

/**
 * Agent 单步协议客户端（/api/agent）。
 *
 * 与 assistantStream 的差异：这里的流会在「需要客户端工具」时提前结束，
 * 调用方执行完本地工具后，用 POST tool-result 换一条新流继续推进。
 */

export class AgentRequestError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message)
  }
}

/** 服务端错误码 → 用户可读文案 */
export const RUN_ERRORS: Record<string, string> = {
  run_not_found: '本轮任务已失效，请重新发送。',
  max_steps: '工具调用步数超出上限，已停止。可以把问题拆小一些再问。',
  generation_failed: '生成失败，请稍后重试。',
  failed: '本轮生成失败，请重试。',
  cancelled: '本轮已取消。'
}

/** 服务端判定为重复提问、复用原运行时的返回体 */
export interface ReusedRun {
  runId: string
  status: string
  mode?: string
  pendingTools?: unknown[]
}

/**
 * 订阅一个 Agent 流的生命周期。
 *
 * @param path  createRun 或 toolResult 对应的接口路径
 * @param body  请求体（创建运行时是问题，回传工具时是工具结果）
 * @returns 命中幂等（同一条提问已执行过）时返回原运行信息，调用方改为按游标重放事件
 */
export async function streamAgent(
  path: string,
  body: unknown,
  signal: AbortSignal,
  onEvent: (event: AgentRunEvent) => void
): Promise<ReusedRun | null> {
  const authorization = gatewayAuthorization()
  let response: Response
  try {
    response = await fetch(GATEWAY_PREFIX + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization
      },
      signal,
      body: JSON.stringify(body)
    })
  } catch {
    throw new AgentRequestError('无法连接企业网关，请检查网络后重试。', true)
  }

  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  ) {
    const reused = response.ok ? await readReusedRun(response) : null
    if (reused) return reused
    void response.body?.cancel().catch(() => {})
    if (response.status === 401) invalidateGatewayToken(authorization)
    const message =
      response.status === 401
        ? '登录已过期，请重新登录。'
        : response.status === 404
          ? '本轮任务已失效，请重新发送。'
          : response.status === 409
            ? '该会话已有进行中的任务，请先停止或等待完成。'
            : '助手服务暂时不可用，请重试。'
    throw new AgentRequestError(message, [408, 502, 503, 504].includes(response.status))
  }

  for await (const frame of readFrames(response.body)) {
    let event: AgentRunEvent
    try {
      const parsed = JSON.parse(frame) as AgentRunEvent
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') {
        throw new Error('invalid event')
      }
      event = parsed
    } catch {
      throw new AgentRequestError('收到格式异常的对话数据，请重试。')
    }
    onEvent(event)
  }
  return null
}

/** 读取「复用已有运行」的 JSON 返回体；不是这种响应就返回 null */
async function readReusedRun(response: Response): Promise<ReusedRun | null> {
  try {
    const data = (await response.json()) as {
      reused?: boolean
      runId?: string
      status?: string
      mode?: string
      pendingTools?: unknown[]
    }
    if (data?.reused !== true || typeof data.runId !== 'string') return null
    return {
      runId: data.runId,
      status: String(data.status ?? ''),
      mode: typeof data.mode === 'string' ? data.mode : undefined,
      pendingTools: Array.isArray(data.pendingTools) ? data.pendingTools : []
    }
  } catch {
    return null
  }
}

/**
 * 确保服务端存在与本地同 ID 的会话。
 * 服务端按主键 upsert，重复调用是安全的。
 */
export async function ensureAgentSession(sessionId: string, title: string): Promise<void> {
  await post(
    api.agent.sessions,
    { id: sessionId, title: (title || '新会话').slice(0, 64) },
    { fallback: '创建会话失败' }
  )
}

/** 通知服务端取消本轮运行；用户主动停止时调用，失败不影响本地中断。 */
export function cancelAgentRun(runId: string): void {
  if (!runId) return
  void post(api.agent.cancel(runId), {}, { fallback: '取消任务失败' }).catch(() => {})
}

/**
 * 在后台发起一次运行：服务端只落库排队并立刻返回 runId，
 * 之后由 worker 推进，客户端用 pollRunEvents 拉进度。
 * 执行阶段改多个文件时用这条路径，避免一条连接挂到超时。
 */
export async function createBackgroundRun(
  sessionId: string,
  body: AgentRunRequest
): Promise<{ runId: string; status?: string; reused?: boolean }> {
  return post<{ runId: string; status?: string; reused?: boolean }>(
    api.agent.createRun(sessionId),
    body,
    { fallback: '发起任务失败' }
  )
}

/** 回传本地工具结果并让运行重新排队（后台模式，不返回事件流） */
export async function submitBackgroundToolResult(
  runId: string,
  body: Record<string, unknown>
): Promise<void> {
  await post(api.agent.toolResult(runId), body, { fallback: '回传工具结果失败' })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new AgentRequestError('已取消'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 按 seq 游标拉取后台运行的事件，直到运行到达终态。
 * @returns 终态 status（completed / failed / cancelled）或 awaiting_tool
 */
export async function pollRunEvents(
  runId: string,
  after: number,
  signal: AbortSignal,
  onEvent: (event: AgentRunEvent) => void,
  onSeq: (seq: number) => void,
  interval = 500
): Promise<string> {
  let cursor = after
  for (;;) {
    if (signal.aborted) throw new AgentRequestError('已取消')
    const data = await get<{
      status: string
      events: Array<{ seq: number; payload: AgentRunEvent }>
      nextAfter: number
    }>(api.agent.runEvents(runId, cursor), { fallback: '读取任务进度失败' })

    for (const item of data.events ?? []) {
      onEvent(item.payload)
      if (item.seq > cursor) cursor = item.seq
    }
    onSeq(cursor)

    const { status } = data
    if (status === 'awaiting_tool' || status === 'completed' || status === 'failed' || status === 'cancelled') {
      return status
    }
    await delay(interval, signal)
  }
}
