import { ASSISTANT_INPUT_LIMIT } from '@shared/types'
import { AssistantRequestError, GATEWAY_ORIGIN, streamAssistant } from './assistant'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { isAbsolute, extname, join, relative, resolve } from 'node:path'
import { IPC } from '@shared/ipc'
import type {
  AgentEvent,
  AppSettings,
  AuthSession,
  FileAttachment,
  FileNode,
  ChatMessage,
  MessageStatus,
  RunMetrics,
  RagDocMeta,
  SendPayload,
  Session,
  WorkspaceFileContent
} from '@shared/types'
import {
  addRecentWorkspace,
  createSession,
  deleteSession,
  getMemory,
  getRecentWorkspaces,
  getSession,
  getSettings,
  listSessions,
  saveMemory,
  saveSession,
  saveSettings
} from './store'
import { clearGatewayToken, getGatewayToken, setGatewayToken } from './secrets'
import { clearRagDocs, listRagDocs, removeRagDoc, uploadRagFiles } from './knowledge'
import { beginNetLog, clearNetLog, netLogList } from './netlog'

/** 文件树与目录遍历时跳过的目录（标识符保留，供工作区展示使用） */
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'out',
  'build',
  'release',
  '.next',
  '.turbo',
  'coverage',
  '__pycache__',
  '.venv',
  'venv'
])

/** 单个文件读取上限（预览）；超出部分不返回 */
const MAX_WORKSPACE_FILE_BYTES = 256 * 1024
/** 附加到模型上下文时每个文件的字符上限，避免撑爆上下文 */
const MAX_PROMPT_FILE_CHARS = 16_000
/** 单轮最多引用的文件数 */
const MAX_ATTACHMENTS = 5

const SENSITIVE_FILE = [
  /^\.env(\..*)?$/i,
  /\.(pem|key|p12|pfx|keystore)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^credentials(\.json)?$/i
]

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.css': 'css',
  '.less': 'less',
  '.scss': 'scss',
  '.html': 'xml',
  '.htm': 'xml',
  '.vue': 'xml',
  '.md': 'markdown',
  '.py': 'python',
  '.java': 'java',
  '.go': 'go',
  '.rs': 'rust',
  '.sql': 'sql',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sh': 'bash',
  '.ps1': 'powershell',
  '.xml': 'xml',
  '.toml': 'ini',
  '.ini': 'ini'
}

/**
 * 读取工作区内的文本文件。
 * 安全边界全部在主进程完成：越界校验、符号链接校验、敏感文件拦截、二进制拦截、大小截断。
 */
async function readWorkspaceFile(relPath: string): Promise<WorkspaceFileContent> {
  const root = getSettings().workspaceRoot
  if (!root) throw new Error('尚未选择主工作区，请先选择主工作区')
  const requested = String(relPath ?? '').trim().replace(/^[\\/]+/, '')
  if (!requested) throw new Error('请提供文件路径')
  const name = requested.split(/[\\/]/).pop() ?? requested
  if (SENSITIVE_FILE.some((pattern) => pattern.test(name))) {
    throw new Error(`出于安全考虑，不读取 ${name}`)
  }

  const realRoot = await fs.realpath(root)
  const target = resolve(root, requested)
  const realTarget = await fs.realpath(target).catch(() => {
    throw new Error(`文件不存在：${requested}`)
  })
  const rel = relative(realRoot, realTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('路径越界')

  const stat = await fs.stat(realTarget)
  if (!stat.isFile()) throw new Error('只能读取文件')
  if (stat.size === 0) {
    return { path: rel.split('\\').join('/'), name, size: 0, content: '', language: 'text', truncated: false }
  }

  const length = Math.min(stat.size, MAX_WORKSPACE_FILE_BYTES)
  const buffer = Buffer.alloc(length)
  const handle = await fs.open(realTarget, 'r')
  try {
    await handle.read(buffer, 0, length, 0)
  } finally {
    await handle.close()
  }
  if (buffer.includes(0)) throw new Error('二进制文件不支持预览')

  return {
    path: rel.split('\\').join('/'),
    name,
    size: stat.size,
    content: buffer.toString('utf8'),
    language: LANGUAGE_BY_EXT[extname(name).toLowerCase()] ?? 'text',
    truncated: stat.size > length
  }
}

/** 把引用文件拼进本轮问题；只拼当前轮，历史消息保持原文 */
async function composeWithAttachments(text: string, attachments: FileAttachment[] = []): Promise<string> {
  if (!attachments.length) return text
  const blocks: string[] = []
  for (const file of attachments.slice(0, MAX_ATTACHMENTS)) {
    try {
      const data = await readWorkspaceFile(file.path)
      const body = data.content.length > MAX_PROMPT_FILE_CHARS
        ? `${data.content.slice(0, MAX_PROMPT_FILE_CHARS)}\n…（已截断）`
        : data.content
      blocks.push(`<file path="${data.path}">\n${body}\n</file>`)
    } catch {
      // 文件在发送后被删除或变更时跳过，不阻断对话
    }
  }
  if (!blocks.length) return text
  return `以下是用户主动引用的工作区文件内容：\n${blocks.join('\n')}\n\n用户问题：${text}`
}


/** 向所有窗口广播事件（流式 token、审批请求等） */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.webContents.send(channel, payload)
  }
}

let authExpiryTimer: ReturnType<typeof setTimeout> | null = null

/** 清理本地会话并按需通知渲染层；网络故障不能调用这里 */
function clearAuthSession(message?: string, notify = true): void {
  const hadToken = Boolean(getGatewayToken())
  clearGatewayToken()
  if (authExpiryTimer) clearTimeout(authExpiryTimer)
  authExpiryTimer = null
  activeRun?.controller.abort()
  if (notify && hadToken && message) {
    broadcast(IPC.authUnauthorized, { reason: 'expired', message })
  }
}

function scheduleAuthExpiry(expiresAt: number | null): void {
  if (authExpiryTimer) clearTimeout(authExpiryTimer)
  authExpiryTimer = null
  if (!expiresAt) return
  const delay = expiresAt - Date.now()
  if (delay <= 0) {
    clearAuthSession('登录已过期，请重新登录')
    return
  }
  authExpiryTimer = setTimeout(
    () => clearAuthSession('登录已过期，请重新登录'),
    Math.min(delay, 2_000_000_000)
  )
}

async function gatewayError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { detail?: string; error?: { message?: string } }
    return body.detail || body.error?.message || `${fallback}：HTTP ${res.status}`
  } catch {
    return `${fallback}：HTTP ${res.status}`
  }
}

interface ActiveRun {
  id: string
  sessionId: string
  controller: AbortController
  discarded: boolean
}

let activeRun: ActiveRun | null = null

/** IPC 合帧间隔与单帧最大字符：突发长文本先落地一次，避免 IPC 与渲染被大包卡住 */
const FLUSH_INTERVAL = 32
const FLUSH_CHARS = 1200
/** 首字到达前的自动重连次数（已收到内容则只保留，不重复生成） */
const STREAM_ATTEMPTS = 3

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function executeRun(run: ActiveRun, session: Session, timeoutMs: number, token: string): Promise<void> {
  const emit = (event: AgentEvent): void => {
    if (!run.discarded) broadcast(IPC.chatEvent, event)
  }
  const question = session.messages[session.messages.length - 1]
  let content = ''
  let pending = ''
  let metrics: RunMetrics | undefined
  let status: MessageStatus = 'done'
  let errorText: string | undefined
  let title = session.title
  let batch: ReturnType<typeof setTimeout> | undefined
  const flush = (): void => {
    batch = undefined
    if (!pending) return
    emit({ type: 'run:delta', runId: run.id, text: pending })
    pending = ''
  }
  const timer = setTimeout(() => run.controller.abort('timeout'), timeoutMs)

  try {
    emit({ type: 'run:start', runId: run.id, session })
    const request = {
      message: await composeWithAttachments(question.content, question.attachments),
      history: session.messages.slice(0, -1)
        .filter((message) => message.role === 'user' || !message.status || message.status === 'done')
        .map(({ role, content }) => ({ role, content })),
      memory: getMemory(),
      useRag: getSettings().useKnowledgeBase
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        await streamAssistant(request, token, run.controller.signal, (event) => {
          if (event.type === 'delta') {
            pending += event.text
            content += event.text
            if (pending.length >= FLUSH_CHARS) {
              clearTimeout(batch)
              flush()
            } else {
              batch ??= setTimeout(flush, FLUSH_INTERVAL)
            }
          } else if (event.type === 'status') {
            emit({ type: 'run:status', runId: run.id, stage: event.stage })
          } else if (event.type === 'tool') {
            emit({ type: 'run:tool', runId: run.id, name: event.name, args: event.args })
          } else {
            metrics = event.metrics
          }
        })
        break
      } catch (error) {
        // 仅在还没收到任何正文时重连，避免重复生成与内容拼接错乱
        if (content.length > 0 || run.controller.signal.aborted || attempt >= STREAM_ATTEMPTS) throw error
        emit({ type: 'run:status', runId: run.id, stage: 'reconnecting' })
        await wait(600 * attempt, run.controller.signal)
        emit({ type: 'run:status', runId: run.id, stage: 'preparing' })
      }
    }
    run.controller.signal.throwIfAborted()
  } catch (error) {
    if (run.controller.signal.reason === 'timeout') {
      status = 'error'
      errorText = '生成超时。可以保留已收到的内容，或重试本轮。'
    } else if (run.controller.signal.aborted) {
      status = 'aborted'
    } else {
      status = 'error'
      errorText = error instanceof AssistantRequestError || error instanceof Error && error.name === 'Error'
        ? error.message
        : '回复连接中断，请重试。'
      if (error instanceof AssistantRequestError && error.status === 401 && getGatewayToken() === token) {
        clearAuthSession('登录已过期，请重新登录')
      }
    }
  } finally {
    clearTimeout(timer)
    clearTimeout(batch)
    if (activeRun === run) activeRun = null
  }

  if (run.discarded) return
  const message: ChatMessage = {
    id: randomUUID(),
    role: 'assistant',
    content,
    createdAt: Date.now(),
    status,
    error: errorText,
    metrics
  }
  session.messages.push(message)
  let persistenceError: string | undefined
  try {
    title = getSession(session.id)?.title ?? title
    session.title = title
    saveSession(session)
  } catch {
    persistenceError = '这轮回复未能保存到磁盘，关闭应用前可以先复制内容。'
  }
  emit({ type: 'run:end', runId: run.id, session, persistenceError })
}


export function registerIpc(): void {
  /* ===== 窗口控制 ===== */
  ipcMain.handle(IPC.windowMinimize, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize()
  })
  ipcMain.handle(IPC.windowToggleMaximize, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return false
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
    return win.isMaximized()
  })
  ipcMain.handle(IPC.windowClose, (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close()
  })

  /* ===== 应用信息 ===== */
  ipcMain.handle(IPC.appInfo, () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    userData: app.getPath('userData')
  }))

  /* ===== 设置 ===== */
  ipcMain.handle(IPC.settingsGet, () => getSettings())
  ipcMain.handle(IPC.settingsSave, (_event, patch: Partial<AppSettings>) => saveSettings(patch))


  ipcMain.handle(
    IPC.authLogin,
    async (_event, payload: { username: string; password: string }): Promise<AuthSession> => {
      // 只记录用户名，密码不落日志
      const trace = beginNetLog({
        label: '登录',
        method: 'POST',
        url: `${GATEWAY_ORIGIN}/api/auth/login`,
        requestBody: JSON.stringify({ username: payload.username })
      })
      let res: Response
      try {
        res = await fetch(`${GATEWAY_ORIGIN}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: payload.username, password: payload.password })
        })
      } catch (error) {
        trace.fail(error)
        throw new Error('无法连接企业网关，请确认 coza-gateway 已启动后重试')
      }
      trace.respond(res.status)
      try {
        if (!res.ok) throw new Error(await gatewayError(res, '登录失败'))
        const data = (await res.json()) as {
          token?: string
          user: AuthSession['user']
          expiresAt: number | null
        }
        if (!data.token || !data.user) throw new Error('网关登录响应不完整，请稍后重试')
        // JWT 只保存在主进程 safeStorage，绝不在 IPC 返回值中交给渲染层
        setGatewayToken(data.token)
        scheduleAuthExpiry(data.expiresAt)
        trace.finish()
        return { user: data.user, expiresAt: data.expiresAt }
      } catch (error) {
        trace.fail(error)
        throw error
      }
    }
  )

  ipcMain.handle(IPC.authSession, async (): Promise<AuthSession | null> => {
    const token = getGatewayToken()
    if (!token) return null
    const trace = beginNetLog({
      label: '校验登录态',
      method: 'GET',
      url: `${GATEWAY_ORIGIN}/api/auth/me`
    })
    let res: Response
    try {
      res = await fetch(`${GATEWAY_ORIGIN}/api/auth/me`, {
        headers: { authorization: `Bearer ${token}` }
      })
    } catch (error) {
      trace.fail(error)
      // 网络故障不代表登录失效：保留本地 Token，允许稍后重试恢复
      throw new Error('暂时无法连接企业网关，请检查服务后重试')
    }
    trace.respond(res.status)
    try {
      if (res.status === 401) {
        clearAuthSession('登录已过期，请重新登录')
        trace.finish()
        return null
      }
      if (!res.ok) throw new Error(await gatewayError(res, '登录状态校验失败'))
      const data = (await res.json()) as AuthSession
      scheduleAuthExpiry(data.expiresAt)
      trace.finish()
      return { user: data.user, expiresAt: data.expiresAt }
    } catch (error) {
      trace.fail(error)
      throw error
    }
  })

  ipcMain.handle(IPC.authLogout, () => {
    clearAuthSession(undefined, false)
  })

  /* ===== 工作区 ===== */
  ipcMain.handle(IPC.workspacePick, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    // 弹系统目录选择框（必须在主进程调，渲染层没权限）
    const result = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: '选择主工作区' })
      : await dialog.showOpenDialog({ properties: ['openDirectory'], title: '选择主工作区' })
    if (result.canceled || !result.filePaths.length) return null
    const root = result.filePaths[0]
    saveSettings({ workspaceRoot: root })
    addRecentWorkspace(root)
    const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root
    return { root, name }
  })
  ipcMain.handle(IPC.workspaceRecent, () => getRecentWorkspaces())

  /* ===== 工作区文件树（惰性列目录） ===== */
  ipcMain.handle(IPC.workspaceTree, async (_event, relPath: string): Promise<FileNode[]> => {
    const root = getSettings().workspaceRoot
    if (!root) throw new Error('尚未选择主工作区，请先选择主工作区')
    const target = resolve(root, String(relPath || '.'))
    const rel = relative(root, target)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('路径越界')
    const entries = await fs.readdir(target, { withFileTypes: true })
    const nodes: FileNode[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue
      } else if (!entry.isFile()) {
        continue
      }
      nodes.push({
        name: entry.name,
        path: rel ? join(rel, entry.name) : entry.name,
        type: entry.isDirectory() ? 'dir' : 'file'
      })
    }
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return nodes.slice(0, 400)
  })

  /* ===== 读取工作区文件（预览 / 引用） ===== */
  ipcMain.handle(IPC.workspaceRead, (_event, relPath: string) => readWorkspaceFile(String(relPath ?? '')))

  /* ===== 会话 ===== */
  ipcMain.handle(IPC.sessionsList, () => listSessions())
  ipcMain.handle(IPC.sessionCreate, () => createSession(getSettings()))
  ipcMain.handle(IPC.sessionGet, (_event, id: string) => getSession(id))
  ipcMain.handle(IPC.sessionDelete, (_event, id: string) => {
    // 删除时若有正在运行的任务，先中断它
    activeRun?.controller.abort()
    deleteSession(id)
    return listSessions()
  })

  ipcMain.handle(IPC.chatSend, async (_event, payload: SendPayload) => {
    if (activeRun) return { ok: false, error: '已有回复正在生成，请等待或停止。' }
    const token = getGatewayToken()
    if (!token) return { ok: false, error: '登录已失效，请重新登录。' }
    const session = getSession(payload.sessionId)
    if (!session) return { ok: false, error: '会话不存在，请新建会话。' }

    if ('retry' in payload) {
      const last = session.messages[session.messages.length - 1]
      if (last?.role === 'assistant' && (last.status === 'error' || last.status === 'aborted')) {
        session.messages.pop()
      }
      if (session.messages[session.messages.length - 1]?.role !== 'user') {
        return { ok: false, error: '没有可重试的消息。' }
      }
    } else {
      const text = payload.text.trim()
      if (!text || text.length > ASSISTANT_INPUT_LIMIT) {
        return { ok: false, error: '请输入有效消息，最多 20 万字符。' }
      }
      const attachments: FileAttachment[] = []
      for (const file of (payload.files ?? []).slice(0, MAX_ATTACHMENTS)) {
        if (!file || typeof file.path !== 'string' || !file.path.trim()) continue
        try {
          // 在写会话前先校验文件：越界、敏感文件、二进制都会在这里被拦下
          const data = await readWorkspaceFile(file.path)
          attachments.push({ path: data.path, name: data.name, size: data.size })
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      }
      session.messages.push({
        id: randomUUID(),
        role: 'user',
        content: text,
        createdAt: Date.now(),
        status: 'done',
        attachments: attachments.length ? attachments : undefined
      })
      if (session.title === '新会话') {
        const title = text.replace(/\s+/g, ' ')
        session.title = title.length > 24 ? title.slice(0, 24) + '…' : title
      }
    }

    const timeoutMs = getSettings().runTimeoutMs
    saveSession(session)
    const run = { id: payload.runId, sessionId: session.id, controller: new AbortController(), discarded: false }
    activeRun = run
    void executeRun(run, session, timeoutMs, token)
    return { ok: true }
  })

  ipcMain.handle(IPC.chatAbort, (_event, runId: string) => {
    if (activeRun?.id !== runId) return false
    activeRun.controller.abort()
    return true
  })


  /* ===== 企业知识库（服务端 RAG） ===== */
  ipcMain.handle(IPC.ragList, (): Promise<RagDocMeta[]> => listRagDocs())
  ipcMain.handle(IPC.ragImport, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const options = {
      title: '选择要导入知识库的文档',
      properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      filters: [
        {
          name: '文档（PDF 与文本）',
          extensions: ['md', 'markdown', 'txt', 'json', 'log', 'csv', 'ts', 'tsx', 'js', 'py', 'java', 'go', 'sql', 'pdf']
        }
      ]
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths.length) {
      return { ok: false, message: '已取消', docs: await listRagDocs() }
    }
    try {
      const { added, docs } = await uploadRagFiles(result.filePaths)
      return { ok: true, message: `已上传 ${added.length} 个文档`, docs }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        docs: await listRagDocs().catch(() => [])
      }
    }
  })
  ipcMain.handle(IPC.ragRemove, (_event, id: string) => removeRagDoc(id))
  ipcMain.handle(IPC.ragClear, () => clearRagDocs())

  /* ===== 长期记忆 ===== */
  ipcMain.handle(IPC.memoryGet, () => getMemory())
  ipcMain.handle(IPC.memorySave, (_event, text: string) => {
    saveMemory(String(text ?? ''))
    return true
  })

  /* ===== 开发调试：主进程网络请求记录（生产构建返回空） ===== */
  ipcMain.handle(IPC.netLogList, () => netLogList())
  ipcMain.handle(IPC.netLogClear, () => clearNetLog())
}
