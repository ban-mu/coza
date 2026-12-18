import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { AppSettings, Session, SessionMeta } from '@shared/types'

export const DEFAULT_SETTINGS: AppSettings = {
  workspaceRoot: null,
  runTimeoutMs: 300000,
  useKnowledgeBase: true,
  localTools: false
}

export function dataDir(): string {
  const dir = join(app.getPath('userData'), 'data')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function sessionsDir(): string {
  const dir = join(dataDir(), 'sessions')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf-8')
  renameSync(tmp, file)
}

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as T
  } catch {
    return fallback
  }
}

const settingsFile = (): string => join(dataDir(), 'settings.json')

function normalizeSettings(settings: Partial<AppSettings>): AppSettings {
  const timeout = Number(settings.runTimeoutMs)
  return {
    workspaceRoot: typeof settings.workspaceRoot === 'string' ? settings.workspaceRoot : null,
    runTimeoutMs: Number.isFinite(timeout)
      ? Math.min(Math.max(Math.round(timeout), 30000), 1800000)
      : DEFAULT_SETTINGS.runTimeoutMs,
    useKnowledgeBase:
      typeof settings.useKnowledgeBase === 'boolean'
        ? settings.useKnowledgeBase
        : DEFAULT_SETTINGS.useKnowledgeBase,
    localTools:
      typeof settings.localTools === 'boolean' ? settings.localTools : DEFAULT_SETTINGS.localTools
  }
}

export function getSettings(): AppSettings {
  const stored = readJson<Partial<AppSettings>>(settingsFile(), {})
  return normalizeSettings({ ...DEFAULT_SETTINGS, ...stored })
}

export function saveSettings(patch: Partial<AppSettings>): AppSettings {
  const next = normalizeSettings({ ...getSettings(), ...patch })
  writeJsonAtomic(settingsFile(), next)
  return next
}

/** 长期记忆文件：纯文本，每次对话注入 System Prompt */
function memoryFile(): string {
  return join(dataDir(), 'memory.md')
}

export function getMemory(): string {
  const file = memoryFile()
  if (!existsSync(file)) return ''
  try {
    return readFileSync(file, 'utf-8')
  } catch {
    return ''
  }
}

export function saveMemory(text: string): void {
  writeFileSync(memoryFile(), text, 'utf-8')
}

const sessionFile = (id: string): string => join(sessionsDir(), `${id}.json`)

export function listSessions(): SessionMeta[] {
  const dir = sessionsDir()
  const metas: SessionMeta[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const session = readJson<Session | null>(join(dir, name), null)
    if (!session?.id) continue
    metas.push({
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messages?.length ?? 0,
      workspaceRoot: session.workspaceRoot ?? null
    })
  }
  return metas.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function getSession(id: string): Session | null {
  return readJson<Session | null>(sessionFile(id), null)
}

export function saveSession(session: Session): void {
  session.updatedAt = Date.now()
  writeJsonAtomic(sessionFile(session.id), session)
}

export function createSession(
  settings: AppSettings,
  workspaceRoot: string | null = settings.workspaceRoot
): Session {
  const now = Date.now()
  const session: Session = {
    id: randomUUID(),
    title: '新会话',
    createdAt: now,
    updatedAt: now,
    workspaceRoot,
    messages: []
  }
  saveSession(session)
  return session
}

export function deleteSession(id: string): void {
  const file = sessionFile(id)
  if (existsSync(file)) unlinkSync(file)
}

export interface RecentWorkspace {
  root: string
  name: string
  openedAt: number
}

const recentFile = (): string => join(dataDir(), 'workspaces.json')

export function getRecentWorkspaces(): RecentWorkspace[] {
  return readJson<RecentWorkspace[]>(recentFile(), [])
}

export function addRecentWorkspace(root: string): RecentWorkspace[] {
  const existing = getRecentWorkspaces().find((item) => item.root === root)
  const name = existing?.name ?? root.split(/[\\/]/).filter(Boolean).pop() ?? root
  const list = getRecentWorkspaces().filter((item) => item.root !== root)
  list.unshift({ root, name, openedAt: Date.now() })
  const trimmed = list.slice(0, 8)
  writeJsonAtomic(recentFile(), trimmed)
  return trimmed
}

/** 重命名项目（只改展示名，不动目录） */
export function renameRecentWorkspace(root: string, name: string): RecentWorkspace[] {
  const trimmed = name.trim()
  const list = getRecentWorkspaces().map((item) =>
    item.root === root ? { ...item, name: trimmed || item.name } : item
  )
  writeJsonAtomic(recentFile(), list)
  return list
}

/** 从项目列表移除（会话由调用方一并删除） */
export function removeRecentWorkspace(root: string): RecentWorkspace[] {
  const list = getRecentWorkspaces().filter((item) => item.root !== root)
  writeJsonAtomic(recentFile(), list)
  return list
}
