import type { NetLogEntry } from '@shared/types'

/** 内存中保留的最大条数 */
const MAX_ENTRIES = 100
/** 请求体记录上限 */
const MAX_BODY_CHARS = 8_000
/** 响应预览上限 */
const MAX_PREVIEW_CHARS = 2_000

const enabled = import.meta.env.DEV
const entries: NetLogEntry[] = []
const listeners = new Set<(entry: NetLogEntry) => void>()

export function onNetLogEntry(listener: (entry: NetLogEntry) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) + `…（共 ${text.length} 字符）` : text
}

function publish(entry: NetLogEntry): void {
  if (!entries.includes(entry)) return
  const snapshot = { ...entry }
  for (const listener of listeners) listener(snapshot)
}

export interface NetLogRequest {
  label: string
  method: string
  url: string
  /** 不要传密码、token 等敏感信息 */
  requestBody?: string
}

export interface NetLogTrace {
  /** 收到响应头 */
  respond(status: number): void
  /** 收到一个数据块（SSE 一帧、普通响应多次读取） */
  chunk(size: number): void
  /** 追加响应文本预览（内部按上限截断） */
  preview(text: string): void
  /** 正常结束 */
  finish(): void
  /** 异常结束 */
  fail(error: unknown): void
}

/** 空实现：生产构建下返回，调用方无需判断 */
const NOOP_TRACE: NetLogTrace = {
  respond() {},
  chunk() {},
  preview() {},
  finish() {},
  fail() {}
}

export function netLogList(): NetLogEntry[] {
  return enabled ? entries.slice() : []
}

export function clearNetLog(): void {
  entries.length = 0
}

/**
 * 开始记录一次渲染进程请求。返回的 trace 需要在请求过程中逐步调用，
 * 结束时调用 finish() 或 fail()。
 */
export function beginNetLog(req: NetLogRequest): NetLogTrace {
  if (!enabled) return NOOP_TRACE

  const entry: NetLogEntry = {
    id: crypto.randomUUID(),
    label: req.label,
    method: req.method,
    url: req.url,
    requestBody: req.requestBody ? truncate(req.requestBody, MAX_BODY_CHARS) : undefined,
    startedAt: Date.now(),
    pending: true
  }

  entries.push(entry)
  if (entries.length > MAX_ENTRIES) entries.shift()
  publish(entry)

  const start = performance.now()
  let firstByte = false
  let previewText = ''

  const settle = (): void => {
    entry.totalMs = Math.round(performance.now() - start)
    entry.pending = false
    if (previewText) entry.responsePreview = previewText.slice(0, MAX_PREVIEW_CHARS)
    publish(entry)
  }

  return {
    respond(status) {
      entry.status = status
      entry.ok = status >= 200 && status < 300
      entry.headersMs = Math.round(performance.now() - start)
      publish(entry)
    },
    chunk(size) {
      if (!firstByte) {
        firstByte = true
        entry.firstByteMs = Math.round(performance.now() - start)
      }
      entry.chunks = (entry.chunks ?? 0) + 1
      entry.bytes = (entry.bytes ?? 0) + size
    },
    preview(text) {
      if (previewText.length < MAX_PREVIEW_CHARS) previewText += text
    },
    finish() {
      settle()
    },
    fail(error) {
      entry.error = error instanceof Error ? error.message : String(error)
      settle()
    }
  }
}
