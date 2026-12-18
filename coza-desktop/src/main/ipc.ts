import { ASSISTANT_INPUT_LIMIT } from '@shared/types'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { isAbsolute, extname, dirname, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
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
  removeRecentWorkspace,
  renameRecentWorkspace,
  saveMemory,
  saveSession,
  saveSettings
} from './store'
import { getGatewayToken, setGatewayToken } from './secrets'
import { buildUnifiedDiff } from './unifiedDiff'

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
 * range 用于模型按需读取行区间（1 起始、含端点），不传时返回整个文件。
 */
async function readWorkspaceFile(
  relPath: string,
  range?: { startLine?: number; endLine?: number }
): Promise<WorkspaceFileContent> {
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
  console.log(range, 'range')

  const length = Math.min(stat.size, MAX_WORKSPACE_FILE_BYTES)
  const buffer = Buffer.alloc(length)
  const handle = await fs.open(realTarget, 'r')
  try {
    await handle.read(buffer, 0, length, 0)
  } finally {
    await handle.close()
  }
  if (buffer.includes(0)) throw new Error('二进制文件不支持预览')

  let content = buffer.toString('utf8')
  let truncated = stat.size > length
  // 行区间切片：模型单次只读必要行，避免一次吞掉整个项目文件
  if (range && (range.startLine !== undefined || range.endLine !== undefined)) {
    const lines = content.split(/\r?\n/)
    const start = Math.max(1, Math.floor(Number(range.startLine) || 1))
    const end = Math.min(
      Number.isFinite(Number(range.endLine)) ? Math.floor(Number(range.endLine)) : lines.length,
      lines.length
    )
    content = lines.slice(start - 1, end).join('\n')
    truncated = truncated || end < lines.length
  }
  console.log(content, 'content6989')
  return {
    path: rel.split('\\').join('/'),
    name,
    size: stat.size,
    content,
    language: LANGUAGE_BY_EXT[extname(name).toLowerCase()] ?? 'text',
    truncated
  }
}

/** 模型工具 list_workspace_dir 的节点上限，避免超大仓库把上下文撑爆 */
const MAX_TREE_NODES = 600
/** 模型工具 search_workspace 单次最多扫描的文件数 */
const MAX_SEARCH_FILES = 2000
/** 参与搜索的单文件大小上限 */
const MAX_SEARCH_FILE_BYTES = 256 * 1024
/** run_shell_command 的超时时间与输出上限：命令必须在可预期的范围内结束 */
const SHELL_TIMEOUT_MS = 15_000
const MAX_SHELL_OUTPUT_CHARS = 16_000
/** 单次命令的 stdout/stderr 缓冲上限，超出会被 execFile 截断 */
const MAX_SHELL_BUFFER = 4 * 1024 * 1024

/**
 * 递归列出工作区目录结构（文本形式），供模型工具 list_workspace_dir 使用。
 * 与文件树同源：跳过隐藏目录、构建产物、敏感文件，并限定深度与节点数。
 */
async function listWorkspaceTree(relPath = '', depth = 2): Promise<string> {
  const root = getSettings().workspaceRoot
  if (!root) throw new Error('尚未选择主工作区，请先选择主工作区')
  const base = resolve(root, String(relPath || '.'))
  const relBase = relative(root, base)
  if (relBase.startsWith('..') || isAbsolute(relBase)) throw new Error('路径越界')

  const limit = Math.min(Math.max(Math.floor(Number(depth) || 2), 1), 3)
  const lines: string[] = []
  let count = 0

  const walk = async (dir: string, level: number): Promise<void> => {
    if (level > limit || count >= MAX_TREE_NODES) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    for (const entry of entries) {
      if (count >= MAX_TREE_NODES) return
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue
        lines.push(`${'  '.repeat(level)}${entry.name}/`)
        count += 1
        await walk(join(dir, entry.name), level + 1)
      } else if (entry.isFile()) {
        if (SENSITIVE_FILE.some((pattern) => pattern.test(entry.name))) continue
        lines.push(`${'  '.repeat(level)}${entry.name}`)
        count += 1
      }
    }
  }

  lines.push(`${relBase ? relBase.split('\\').join('/') : '.'}/`)
  await walk(base, 1)
  return lines.length > 1 ? lines.join('\n') : '（空目录）'
}

/**
 * 按关键词搜索工作区文件内容，供模型工具 search_workspace 使用。
 * 只扫描已知文本类型，跳过二进制、超大文件与敏感文件。
 */
async function searchWorkspace(query: string, relPath = '', maxResults = 20): Promise<string> {
  const root = getSettings().workspaceRoot
  if (!root) throw new Error('尚未选择主工作区，请先选择主工作区')
  const keyword = String(query ?? '').trim()
  if (!keyword) throw new Error('搜索关键词不能为空')
  const base = resolve(root, String(relPath || '.'))
  const relBase = relative(root, base)
  if (relBase.startsWith('..') || isAbsolute(relBase)) throw new Error('路径越界')

  const limit = Math.min(Math.max(Math.floor(Number(maxResults) || 20), 1), 50)
  const needle = keyword.toLowerCase()
  const hits: string[] = []
  let scanned = 0

  const walk = async (dir: string): Promise<void> => {
    if (hits.length >= limit || scanned >= MAX_SEARCH_FILES) return
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (hits.length >= limit || scanned >= MAX_SEARCH_FILES) return
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue
        await walk(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (SENSITIVE_FILE.some((pattern) => pattern.test(entry.name))) continue
      if (!LANGUAGE_BY_EXT[extname(entry.name).toLowerCase()]) continue

      const full = join(dir, entry.name)
      const stat = await fs.stat(full).catch(() => null)
      if (!stat || stat.size > MAX_SEARCH_FILE_BYTES) continue
      scanned += 1
      const text = await fs.readFile(full, 'utf-8').catch(() => '')
      if (!text || text.includes('\u0000')) continue

      const lines = text.split(/\r?\n/)
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].toLowerCase().includes(needle)) continue
        const rel = relative(root, full).split('\\').join('/')
        hits.push(`${rel}:${index + 1}: ${lines[index].trim().slice(0, 200)}`)
        if (hits.length >= limit) return
      }
    }
  }

  await walk(base)
  return hits.length ? hits.join('\n') : `未找到包含「${keyword}」的内容`
}

/**
 * 在 PowerShell 中执行一条命令，供模型工具 run_shell_command 使用。
 *
 * 安全边界全部在主进程：cwd 限定在主工作区内、强制 15 秒超时、
 * 关闭交互式输入、输出截断；是否允许执行由渲染层先弹确认框决定。
 */
async function runShellCommand(command: string, cwd = ''): Promise<string> {
  const root = getSettings().workspaceRoot
  if (!root) throw new Error('尚未选择主工作区，请先选择主工作区')
  const text = String(command ?? '').trim()
  if (!text) throw new Error('command 不能为空')

  const realRoot = await fs.realpath(root)
  const realTarget = await fs.realpath(resolve(root, String(cwd || '.'))).catch(() => {
    throw new Error(`目录不存在：${cwd || '.'}`)
  })
  const rel = relative(realRoot, realTarget)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('路径越界')

  const { stdout, stderr } = await promisify(execFile)(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', text],
    {
      cwd: realTarget,
      timeout: SHELL_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: MAX_SHELL_BUFFER
    }
  ).catch((error: NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean }) => {
    const output = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim()
    if (error.killed) throw new Error(`命令执行超时（${SHELL_TIMEOUT_MS / 1000} 秒），已终止`)
    throw new Error(output ? `命令执行失败：${output}` : `命令执行失败：${error.message}`)
  })

  const output = [stdout.trim(), stderr.trim() && `[stderr]\n${stderr.trim()}`]
    .filter(Boolean)
    .join('\n')
  return (output || '（命令已执行，无输出）').slice(0, MAX_SHELL_OUTPUT_CHARS)
}

/**
 * 解析写操作的目标文件：必须在工作区内、不能是敏感文件。
 * 新建文件时目标还不存在，所以校验的是父目录的 realpath。
 */
async function resolveWriteTarget(
  relPath: string
): Promise<{ full: string; rel: string; exists: boolean }> {
  const root = getSettings().workspaceRoot
  if (!root) throw new Error('尚未选择主工作区，请先选择主工作区')
  const requested = String(relPath ?? '').trim().replace(/^[\\/]+/, '')
  if (!requested) throw new Error('请提供文件路径')
  const name = requested.split(/[\\/]/).pop() ?? requested
  if (SENSITIVE_FILE.some((pattern) => pattern.test(name))) {
    throw new Error(`出于安全考虑，不允许修改 ${name}`)
  }

  const realRoot = await fs.realpath(root)
  const full = resolve(root, requested)
  const realDir = await fs.realpath(dirname(full)).catch(() => {
    throw new Error(`目录不存在：${dirname(requested)}`)
  })
  const relDir = relative(realRoot, realDir)
  if (relDir.startsWith('..') || isAbsolute(relDir)) throw new Error('路径越界')

  const stat = await fs.stat(full).catch(() => null)
  const exists = Boolean(stat?.isFile())
  if (stat && !stat.isFile()) throw new Error('目标不是文件')
  // 已存在的文件再走一次 realpath，避免通过软链接写到工作区外
  if (exists) {
    const realTarget = await fs.realpath(full)
    const rel = relative(realRoot, realTarget)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('路径越界')
  }

  return { full, rel: relative(realRoot, full).split('\\').join('/'), exists }
}

export interface WorkspaceWriteRequest {
  path: string
  /** replace：精确替换已有文件的一段内容；create：新建文件 */
  mode: 'replace' | 'create'
  oldString?: string
  newString: string
}

export interface WorkspaceWritePreview {
  path: string
  diff: string
  additions: number
  deletions: number
  created: boolean
}

/**
 * 计算写操作的最终内容并生成 diff，**不落盘**。
 * 审批弹窗拿它来展示将要发生的变化，用户点「允许」之后才由 applyWorkspaceWrite 真正写入。
 */
async function previewWorkspaceWrite(
  request: WorkspaceWriteRequest
): Promise<WorkspaceWritePreview & { after: string }> {
  const target = await resolveWriteTarget(request.path)
  const newString = String(request.newString ?? '')

  if (request.mode === 'create') {
    if (target.exists) throw new Error(`文件已存在，请改用替换方式修改：${target.rel}`)
    const diff = buildUnifiedDiff(target.rel, '', newString)
    return { path: target.rel, diff: diff.text, additions: diff.additions, deletions: diff.deletions, created: true, after: newString }
  }

  if (!target.exists) throw new Error(`文件不存在：${target.rel}`)
  const stat = await fs.stat(target.full)
  if (stat.size > MAX_WORKSPACE_FILE_BYTES) {
    throw new Error(`文件超过 ${MAX_WORKSPACE_FILE_BYTES / 1024} KB，不适合整段替换`)
  }
  const oldString = String(request.oldString ?? '')
  if (!oldString) throw new Error('old_string 不能为空')

  const before = await fs.readFile(target.full, 'utf-8')
  if (before.includes('\u0000')) throw new Error('二进制文件不允许修改')

  // 唯一命中校验：0 次说明模型记错了原文，多次说明上下文不够，两种都必须让它重来
  const hits = before.split(oldString).length - 1
  if (hits === 0) throw new Error('文件里找不到 old_string，请先读取文件并按原文逐字复制')
  if (hits > 1) throw new Error(`old_string 在文件中出现 ${hits} 次，请扩大上下文使其唯一`)

  const after = before.split(oldString).join(newString)
  const diff = buildUnifiedDiff(target.rel, before, after)
  console.log(diff, 'diff.text')
  return {
    path: target.rel,
    diff: diff.text,
    additions: diff.additions,
    deletions: diff.deletions,
    created: false,
    after
  }
}

/** 真正写入磁盘；写入前按同一套规则重新校验，避免校验与写入之间文件被改动。 */
async function applyWorkspaceWrite(request: WorkspaceWriteRequest): Promise<WorkspaceWritePreview> {
  const preview = await previewWorkspaceWrite(request)
  const target = await resolveWriteTarget(request.path)
  await fs.writeFile(target.full, preview.after, 'utf-8')
  return {
    path: preview.path,
    diff: preview.diff,
    additions: preview.additions,
    deletions: preview.deletions,
    created: preview.created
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
  ipcMain.handle(IPC.workspaceRename, (_event, root: string, name: string) =>
    renameRecentWorkspace(String(root ?? ''), String(name ?? ''))
  )
  ipcMain.handle(IPC.workspaceRemove, (_event, root: string) =>
    removeRecentWorkspace(String(root ?? ''))
  )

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

  /* ===== 读取工作区文件（预览 / 引用 / 模型按行读取） ===== */
  ipcMain.handle(
    IPC.workspaceRead,
    (_event, relPath: string, range?: { startLine?: number; endLine?: number }) =>
      readWorkspaceFile(String(relPath ?? ''), range)
  )

  /* ===== 供模型工具使用的目录列举与内容搜索 ===== */
  ipcMain.handle(IPC.workspaceList, (_event, relPath?: string, depth?: number) =>
    listWorkspaceTree(relPath ?? '', depth ?? 2)
  )
  ipcMain.handle(
    IPC.workspaceSearch,
    (_event, query: string, relPath?: string, maxResults?: number) =>
      searchWorkspace(query, relPath ?? '', maxResults ?? 20)
  )
  ipcMain.handle(IPC.workspaceShell, (_event, command: string, cwd?: string) =>
    runShellCommand(command, cwd ?? '')
  )

  /* ===== 模型改代码：先出 diff 给用户确认，再落盘 ===== */
  ipcMain.handle(
    IPC.workspaceWritePreview,
    (_event, request: WorkspaceWriteRequest): Promise<WorkspaceWritePreview> =>
      previewWorkspaceWrite(request).then(({ after: _after, ...preview }) => preview)
  )
  ipcMain.handle(
    IPC.workspaceWriteApply,
    (_event, request: WorkspaceWriteRequest) => applyWorkspaceWrite(request)
  )

  /* ===== 敏感操作的人工审批 ===== */
  ipcMain.handle(
    IPC.dialogConfirm,
    async (event, options: { title?: string; detail?: string }): Promise<boolean> => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const title = options?.title || '需要你的确认'
      const boxOptions = {
        type: 'warning' as const,
        buttons: ['拒绝', '允许'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title,
        message: title,
        detail: options?.detail ?? ''
      }
      const { response } = win
        ? await dialog.showMessageBox(win, boxOptions)
        : await dialog.showMessageBox(boxOptions)
      return response === 1
    }
  )

  /* ===== 会话 ===== */
  ipcMain.handle(IPC.sessionsList, () => listSessions())
  ipcMain.handle(IPC.sessionCreate, (_event, workspaceRoot?: string) =>
    createSession(getSettings(), workspaceRoot ?? undefined)
  )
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
        session_id: session.id,
        message: composeWithAttachments(question.content, files),
        client_message_id: question.id,
        created_at: question.createdAt,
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
