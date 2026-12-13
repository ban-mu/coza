import { ASSISTANT_INPUT_LIMIT } from '@shared/types'
import type { AssistantRequest, AssistantStage, RunMetrics } from '@shared/types'
import { GATEWAY_PREFIX } from '@shared/gateway'
import { api } from '@/api/api.js'
import { gatewayAuthorization, invalidateGatewayToken } from '@/api/request.js'

type StreamEvent =
  | { type: 'status'; stage: AssistantStage }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; args: string }
  | { type: 'metrics'; metrics: RunMetrics }

export class AssistantRequestError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message)
  }
}

const SERVER_ERRORS: Record<string, string> = {
  empty_output: '助手没有返回可显示的内容，请重试。',
  output_limit: '回复提前结束。你可以保留已生成内容，或重试本轮。',
  generation_failed: '生成失败，请稍后重试。'
}

/**
 * 把 SSE 字节流解析成「一条条完整的 data 消息」。
 *
 * 这是一个 async 生成器（async function*），返回 AsyncGenerator<string>：
 *   - 普通函数：调用即执行完，return 一个值；
 *   - 生成器：调用只返回一个迭代器对象，函数体一行都不执行；
 *     外部每次 next() 才恢复执行，碰到 yield 再次暂停。
 *   因此消费方必须用 `for await...of`（异步迭代）或手动 `await it.next()`，
 *   普通 `for...of` 只认同步迭代器，用在这里会直接报 "is not async iterable"。
 *
 * 整体流程：
 *   1. 流来了一块数据 → 拼进 buffer
 *   2. 在 buffer 里找 `\n\n` / `\r\n\r\n`（SSE 消息分隔符）
 *   3. 找到一段完整消息 → yield 丢出去
 *   4. 函数暂停，外部拿到这个 frame
 *   5. 外部再请求下一个 → 从 yield 下一行继续，循环找下一条
 *   6. 流读完 done=true → 跳出主循环，finally 清理，迭代器结束
 *
 * 注意：chunk（网络块）和 frame（SSE 消息）粒度不同。
 * 一个 chunk 可能含 0 条、1 条或多条完整消息；没凑齐的半条留在 buffer 等下一块。
 */
export async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  // SSE 事件分隔符：空行。兼容 Unix 的 \n\n 与 Windows 的 \r\n\r\n
  const delimiter = /\r?\n\r?\n/
  // 声明在循环外 → 跨 chunk 复用，用来接住"半条消息"
  let buffer = ''
  try {
    // ===== 主循环：一次 read 对应一个网络 chunk =====
    while (true) {
      const { done, value } = await reader.read().catch(() => {
        throw new AssistantRequestError('回复连接中断，请重试。', true)
      })
      // 步骤 6：流读完，没有更多数据
      if (done) break
      // 步骤 1：字节 → 文本（stream:true 让 decoder 暂存被切断的多字节字符），追加到 buffer
      buffer += decoder.decode(value, { stream: true })

      // 步骤 2：在 buffer 里找第一个空行
      let match = delimiter.exec(buffer)
      // ===== 内层循环：把 buffer 里"已经完整"的消息全部剥出来 =====
      while (match) {
        if (match.index > ASSISTANT_INPUT_LIMIT) throw new Error('对话数据帧过长。')
        // 空行之前 = 一条完整 SSE 消息
        const frame = buffer.slice(0, match.index)
        // 空行之后 = 剩余内容（可能还有下一条，也可能是半条）
        buffer = buffer.slice(match.index + match[0].length)
        // 只取 data: 行；slice(5) 去掉前缀，replace 去掉规范允许的一个空格
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
        // 步骤 3/4：交出这条消息并暂停，等外部下一次 next()
        // 没有 data: 行的帧（如心跳注释 : ping）直接跳过
        if (data.length) yield data.join('\n')
        // 步骤 5：被恢复后从这里继续，在剩余 buffer 里找下一条
        match = delimiter.exec(buffer)
      }
      // 内层结束后 buffer 里是"还没等到空行的半条消息"；异常增长说明服务端没按协议发分隔符
      if (buffer.length > ASSISTANT_INPUT_LIMIT) throw new Error('对话数据帧过长。')
    }
    // 正常结束时冲刷 decoder 内部残留的字节（fatal 模式下顺带校验尾部合法性）
    decoder.decode()
  } finally {
    // 任何退出路径都清理：放弃剩余数据 + 解锁 reader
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
  signal: AbortSignal,
  onEvent: (event: StreamEvent) => void
): Promise<void> {
  const authorization = gatewayAuthorization()
  let response: Response
  try {
    response = await fetch(GATEWAY_PREFIX + api.assistant.stream, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization },
      signal,
      body: JSON.stringify(request)
    })
  } catch {
    throw new AssistantRequestError('无法连接企业网关，请检查网络后重试。', true)
  }

  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    void response.body?.cancel().catch(() => {})
    if (response.status === 401) invalidateGatewayToken(authorization)
    const message = response.status === 429
      ? '账号额度已用完，请联系管理员。'
      : response.status === 401
        ? '登录已过期，请重新登录。'
        : '助手服务暂时不可用，请重试。'
    throw new AssistantRequestError(message, [408, 502, 503, 504].includes(response.status))
  }
  console.log('response', response.body)
  let hasText = false
  // for await...of 专门遍历异步迭代器：每次循环都隐式 await 一次 next()，
  // frame 是 readFrames yield 出来的一条完整消息（字符串），不是网络 chunk。
  // 循环体里 return/throw 会触发迭代器的 return()，让 readFrames 走 finally 清理连接。
  for await (const frame of readFrames(response.body)) {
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
        return
    }
  }
  throw new AssistantRequestError('回复连接提前中断，请重试。', true)
}
