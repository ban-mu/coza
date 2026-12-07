import type { AgentEvent, ChatResult, PreparedChat } from '@shared/types'
import { AssistantRequestError, streamAssistant } from '../api/assistant'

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

export async function runAssistant(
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
              emit({ type: 'run:tool', runId, name: event.name, args: event.args })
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
