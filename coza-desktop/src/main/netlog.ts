/**
 * 主进程网络请求调试记录（仅开发模式）。
 *
 * 背景：主进程用的是 Node 内置 fetch（undici），不经过渲染进程的网络栈，
 * 所以 DevTools 的 Network 面板看不到。这里在 fetch 外面包一层，
 * 记录入参 / 状态码 / 首字节耗时 / 总耗时 / SSE 帧数 / 响应预览：
 *   - 内存保留最近 100 条，通过 IPC 推给渲染层的调试抽屉；
 *   - 同时追加写入 userData/logs/net.jsonl，方便事后检索。
 *
 * 生产构建（app.isPackaged）下全部 no-op，不采集、不写文件、不广播。
 */
import { app, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { IPC } from '@shared/ipc'
import type { NetLogEntry } from '@shared/types'

/** 内存中保留的最大条数 */
const MAX_ENTRIES = 100
/** 请求体记录上限 */
const MAX_BODY_CHARS = 8_000
/** 响应预览上限 */
const MAX_PREVIEW_CHARS = 2_000

const enabled = !app.isPackaged
const entries: NetLogEntry[] = []
let logFile: string | null = null

function getLogFile(): string {
  if (!logFile) logFile = join(app.getPath('userData'), 'logs', 'net.jsonl')
  return logFile
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) + `…（共 ${text.length} 字符）` : text
}

function broadcast(entry: NetLogEntry): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.netLogEvent, entry)
  }
}

function persist(entry: NetLogEntry): void {
  const file = getLogFile()
  void mkdir(dirname(file), { recursive: true })
    .then(() => appendFile(file, JSON.stringify(entry) + '\n', 'utf8'))
    .catch(() => {}) // 写日志失败不能影响业务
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
 * 开始记录一次主进程请求。返回的 trace 需要在请求过程中逐步调用，
 * 结束时调用 finish() 或 fail()。
 */
export function beginNetLog(req: NetLogRequest): NetLogTrace {
  if (!enabled) return NOOP_TRACE

  const entry: NetLogEntry = {
    id: randomUUID(),
    label: req.label,
    method: req.method,
    url: req.url,
    requestBody: req.requestBody ? truncate(req.requestBody, MAX_BODY_CHARS) : undefined,
    startedAt: Date.now(),
    pending: true
  }

  entries.push(entry)
  if (entries.length > MAX_ENTRIES) entries.shift()
  broadcast({ ...entry })

  const start = performance.now()
  let firstByte = false
  let previewText = ''

  const settle = (): void => {
    entry.totalMs = Math.round(performance.now() - start)
    entry.pending = false
    if (previewText) entry.responsePreview = previewText.slice(0, MAX_PREVIEW_CHARS)
    persist(entry)
    broadcast({ ...entry })
  }

  return {
    respond(status) {
      entry.status = status
      entry.ok = status >= 200 && status < 300
      entry.headersMs = Math.round(performance.now() - start)
      broadcast({ ...entry })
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
