import { ASSISTANT_INPUT_LIMIT } from '@shared/types'
import type { AssistantStage, RunMetrics } from '@shared/types'
import { beginNetLog } from './netlog'

export const GATEWAY_ORIGIN = 'http://127.0.0.1:8787'

type AssistantRequest = {
  message: string
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  memory: string
  /** false 时服务端不检索知识库、不绑定工具，直接走模型 */
  useRag: boolean
}

type StreamEvent =
  | { type: 'status'; stage: AssistantStage }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; args: string }
  | { type: 'metrics'; metrics: RunMetrics }

export class AssistantRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
  }
}

const SERVER_ERRORS: Record<string, string> = {
  empty_output: '助手没有返回可显示的内容，请重试。',
  output_limit: '回复提前结束。你可以保留已生成内容，或重试本轮。',
  generation_failed: '生成失败，请稍后重试。'
}

async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const delimiter = /\r?\n\r?\n/
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let match = delimiter.exec(buffer)
      while (match) {
        if (match.index > ASSISTANT_INPUT_LIMIT) throw new Error('对话数据帧过长。')
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
        if (data.length) yield data.join('\n')
        match = delimiter.exec(buffer)
      }
      if (buffer.length > ASSISTANT_INPUT_LIMIT) throw new Error('对话数据帧过长。')
    }
    decoder.decode()
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function readMetrics(event: Record<string, unknown>): RunMetrics | null {
  const { tokens, inputTokens, outputTokens, timeCost } = event
  if (![tokens, inputTokens, outputTokens, timeCost].every(
    (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
  )) return null
  return { tokens, inputTokens, outputTokens, timeCost } as RunMetrics
}

function previewArgs(args: unknown): string {
  if (args === undefined || args === null) return ''
  try {
    const text = JSON.stringify(args)
    return text.length > 160 ? text.slice(0, 160) + '…' : text
  } catch {
    return ''
  }
}

export async function streamAssistant(
  request: AssistantRequest,
  token: string,
  signal: AbortSignal,
  onEvent: (event: StreamEvent) => void
): Promise<void> {
  // 开发模式下记录请求明细（生产构建内部直接 no-op）
  const trace = beginNetLog({
    label: '助手对话',
    method: 'POST',
    url: GATEWAY_ORIGIN + '/v1/assistant/stream',
    requestBody: JSON.stringify(request)
  })

  let response: Response
  try {
    response = await fetch(GATEWAY_ORIGIN + '/v1/assistant/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      signal,
      body: JSON.stringify(request)
    })
  } catch (error) {
    trace.fail(error)
    throw new AssistantRequestError('无法连接企业网关，请检查网络后重试。')
  }

  trace.respond(response.status)

  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    void response.body?.cancel().catch(() => {})
    trace.finish()
    const message = response.status === 429
      ? '账号额度已用完，请联系管理员。'
      : '助手服务暂时不可用，请重试。'
    throw new AssistantRequestError(message, response.status)
  }

  let hasText = false
  try {
    for await (const frame of readFrames(response.body)) {
      trace.chunk(frame.length)
      let event: Record<string, unknown>
      try {
        const parsed = JSON.parse(frame)
        if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') throw new Error()
        event = parsed
      } catch {
        throw new Error('收到格式异常的对话数据，请重试。')
      }

      switch (event.type) {
        case 'status':
          if (event.stage === 'preparing' || event.stage === 'generating' || event.stage === 'working') {
            onEvent({ type: 'status', stage: event.stage })
          }
          break
        case 'delta':
          if (typeof event.text !== 'string') throw new Error('收到格式异常的回复，请重试。')
          trace.preview(event.text)
          hasText ||= Boolean(event.text.trim())
          onEvent({ type: 'delta', text: event.text })
          break
        case 'tool_call':
          if (typeof event.name === 'string' && event.name) {
            onEvent({ type: 'tool', name: event.name, args: previewArgs(event.args) })
          }
          break
        case 'metrics': {
          const metrics = readMetrics(event)
          if (metrics) onEvent({ type: 'metrics', metrics })
          break
        }
        case 'error':
          throw new Error(
            typeof event.code === 'string' && Object.hasOwn(SERVER_ERRORS, event.code)
              ? SERVER_ERRORS[event.code]
              : SERVER_ERRORS.generation_failed
          )
        case 'done':
          if (!hasText) throw new Error(SERVER_ERRORS.empty_output)
          trace.finish()
          return
      }
    }
  } catch (error) {
    trace.fail(error)
    throw error
  }
  trace.fail(new Error('回复连接提前中断'))
  throw new Error('回复连接提前中断，请重试。')
}
