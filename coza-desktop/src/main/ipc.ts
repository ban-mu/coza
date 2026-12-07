import { ASSISTANT_INPUT_LIMIT } from '@shared/types'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { isAbsolute, extname, join, relative, resolve } from 'node:path'
import { IPC } from '@shared/ipc'
import type {
  AppSettings,
  FileAttachment,
  FileNode,
  ChatResult,
  PreparedChat,
  Session,
  SendPayload,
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
import { getGatewayToken, setGatewayToken } from './secrets'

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

/** 校验并读取本轮引用。重试时跳过已经移除或变更的文件。 */
async function readAttachments(files: FileAttachment[], retry: boolean): Promise<WorkspaceFileContent[]> {
  const attachments: WorkspaceFileContent[] = []
  for (const file of files.slice(0, MAX_ATTACHMENTS)) {
    if (!file || typeof file.path !== 'string' || !file.path.trim()) continue
    try {
      attachments.push(await readWorkspaceFile(file.path))
    } catch (error) {
      if (!retry) throw error
    }
  }
  return attachments
}

function composeWithAttachments(text: string, attachments: WorkspaceFileContent[]): string {
  if (!attachments.length) return text
  const blocks = attachments.map(({ path, content }) => {
    const body = content.length > MAX_PROMPT_FILE_CHARS
      ? content.slice(0, MAX_PROMPT_FILE_CHARS) + '\n…（已截断）'
      : content
    return `<file path="${path}">\n${body}\n</file>`
  })
  return `以下是用户主动引用的工作区文件内容：\n${blocks.join('\n')}\n\n用户问题：${text}`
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


  /* ===== 网关凭据的本机存储 ===== */
  ipcMain.handle(IPC.authTokenGet, () => getGatewayToken())
  ipcMain.handle(IPC.authTokenSet, (_event, token: string) => setGatewayToken(token))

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
    deleteSession(id)
    return listSessions()
  })

  /* ===== 对话的本地上下文与持久化 ===== */
  ipcMain.handle(IPC.chatPrepare, async (_event, payload: SendPayload): Promise<PreparedChat> => {
    const original = getSession(payload.sessionId)
    if (!original) throw new Error('会话不存在，请新建会话。')
    const retry = 'retry' in payload
    const previous = original.messages.at(-1)
    const previousQuestion = retry && previous?.role === 'assistant' &&
      (previous.status === 'error' || previous.status === 'aborted')
      ? original.messages.at(-2)
      : previous
    const text = retry ? (previousQuestion?.content ?? '') : payload.text.trim()
    if (retry && previousQuestion?.role !== 'user') throw new Error('没有可重试的消息。')
    if (!retry && (!text || text.length > ASSISTANT_INPUT_LIMIT)) {
      throw new Error('请输入有效消息，最多 20 万字符。')
    }

    const files = await readAttachments((retry ? previousQuestion?.attachments : payload.files) ?? [], retry)
    const session = getSession(payload.sessionId)
    if (!session) throw new Error('会话不存在，请新建会话。')
    if (session.messages.at(-1)?.id !== previous?.id) throw new Error('会话已有更新，请重试。')

    if (retry) {
      if (previous?.role === 'assistant') session.messages.pop()
    } else {
      const attachments = files.map(({ path, name, size }) => ({ path, name, size }))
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

    const question = session.messages[session.messages.length - 1]
    const settings = getSettings()
    saveSession(session)
    return {
      session,
      questionId: question.id,
      timeoutMs: settings.runTimeoutMs,
      request: {
        message: composeWithAttachments(question.content, files),
        history: session.messages.slice(0, -1)
          .filter((message) => message.role === 'user' || !message.status || message.status === 'done')
          .map(({ role, content }) => ({ role, content })),
        memory: getMemory(),
        use_rag: settings.useKnowledgeBase
      }
    }
  })

  ipcMain.handle(IPC.chatComplete, (_event, result: ChatResult): Session | null => {
    const session = getSession(result.sessionId)
    if (!session || session.messages.at(-1)?.id !== result.questionId) return null
    session.messages.push({
      id: randomUUID(),
      role: 'assistant',
      content: result.content,
      createdAt: Date.now(),
      status: result.status,
      error: result.error,
      metrics: result.metrics
    })
    saveSession(session)
    return session
  })

  /* ===== 长期记忆 ===== */
  ipcMain.handle(IPC.memoryGet, () => getMemory())
  ipcMain.handle(IPC.memorySave, (_event, text: string) => {
    saveMemory(String(text ?? ''))
    return true
  })
}
