import { create } from 'zustand'
import type { RecentWorkspaceInfo } from '@shared/api'
import type {
  AgentSessionMessage,
  AppSettings,
  AssistantStage,
  AuthSession,
  ChatMessage,
  FileAttachment,
  RunToolTrace,
  Session,
  SessionMeta,
  WorkspaceFileContent
} from '@shared/types'
import { deleteAgentSession, fetchAgentHistory } from '@/api/agentSessions'

interface ActiveRun {
  id: string
  controller: AbortController
  sessionId: string | null
  stage: AssistantStage | 'sending' | 'stopping'
  text: string
  /** 本轮开始时间，用于计算耗时与首字延迟 */
  startedAt: number
  /** 收到第一个非空增量时间 */
  firstTokenAt: number | null
  /** 本轮工具调用轨迹（执行中/成功/失败），仅在本轮生成期间展示 */
  tools: RunToolTrace[]
}

interface AppState {
  authStatus: 'checking' | 'unauthenticated' | 'authenticated'
  authSession: AuthSession | null
  authNotice: string | null
  settings: AppSettings | null
  sessions: SessionMeta[]
  activeSession: Session | null
  sessionRevision: number
  recent: RecentWorkspaceInfo[]
  run: ActiveRun | null
  draft: string
  /** 本轮引用的工作区文件（只存元信息） */
  attachments: FileAttachment[]
  /** 代码栏已打开的文件（tab），跟随当前项目 */
  tabs: WorkspaceFileContent[]
  /** 代码栏当前激活的文件路径 */
  activePath: string | null
  notice: { type: 'error' | 'info'; text: string } | null

  resetAuth: (message?: string) => void
  refreshSessions: () => Promise<void>
  newSession: (workspaceRoot?: string) => Promise<void>
  /** 新建项目：选择工作区目录，并在该项目下开第一个对话 */
  createProject: () => Promise<void>
  /** 重命名项目（只改展示名，不动磁盘目录） */
  renameProject: (root: string, name: string) => Promise<void>
  /** 移除项目：删除其下所有对话，并从项目列表移除 */
  removeProject: (root: string) => Promise<void>
  openSession: (id: string) => Promise<void>
  removeSession: (id: string) => Promise<void>
  patchSettings: (patch: Partial<AppSettings>) => Promise<void>
  openFile: (path: string) => Promise<void>
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
}

const initialState = {
  authStatus: 'checking' as AppState['authStatus'],
  authSession: null as AuthSession | null,
  authNotice: null as string | null,
  settings: null,
  sessions: [] as SessionMeta[],
  activeSession: null as Session | null,
  sessionRevision: 0,
  recent: [] as RecentWorkspaceInfo[],
  run: null as ActiveRun | null,
  draft: '',
  attachments: [] as FileAttachment[],
  tabs: [] as WorkspaceFileContent[],
  activePath: null as string | null,
  notice: null as AppState['notice']
}

/** 服务端时间统一为 Unix 秒，兼容误传的毫秒值 */
function toMillis(value: number): number {
  return value > 10_000_000_000 ? value : Math.round(value * 1000)
}

/**
 * 合并服务端历史与本地缓存：
 * - 本地提问 ID 与服务端 clientMessageId 对齐，命中点之前的本地消息视为旧协议遗留，保留展示；
 * - 其余以服务端为准，助手消息按 seq 重建；
 * - 末尾失败/中断的本地回复服务端不会保存，追加回来避免消息消失。
 */
function mergeServerHistory(
  local: ChatMessage[],
  history: AgentSessionMessage[]
): ChatMessage[] | null {
  if (!history.length) return null
  const questions = new Set(
    history
      .filter((item) => item.kind === 'human' && item.clientMessageId)
      .map((item) => item.clientMessageId as string)
  )
  const shared = local.findIndex((message) => message.role === 'user' && questions.has(message.id))
  const legacy = shared > 0 ? local.slice(0, shared) : []

  const fromServer: ChatMessage[] = []
  for (const item of history) {
    if (item.kind !== 'human' && item.kind !== 'ai') continue
    fromServer.push({
      id: item.kind === 'human' ? item.clientMessageId || `srv-${item.seq}` : `srv-${item.seq}`,
      role: item.kind === 'human' ? 'user' : 'assistant',
      content: item.content,
      createdAt: toMillis(item.createdAt),
      ...(item.kind === 'ai' ? { status: 'done' as const } : {})
    })
  }

  const trailing: ChatMessage[] = []
  for (let index = local.length - 1; index >= 0; index -= 1) {
    const message = local[index]
    if (message.role !== 'assistant' || !message.status || message.status === 'done') break
    trailing.unshift(message)
  }
  return [...legacy, ...fromServer, ...trailing]
}

/** 拉取服务端历史并合并到当前会话；离线或服务端不可用时继续用本地缓存。 */
async function syncSessionHistory(
  sessionId: string,
  local: Session,
  revision: number
): Promise<void> {
  let history: AgentSessionMessage[]
  try {
    history = await fetchAgentHistory(sessionId)
  } catch {
    return
  }
  const { getState: get, setState: set } = useAppStore
  const state = get()
  if (revision !== state.sessionRevision || state.authStatus !== 'authenticated') return
  if (state.activeSession?.id !== sessionId) return
  if (state.run?.sessionId === sessionId) return
  const messages = mergeServerHistory(local.messages, history) ?? local.messages
  const changed =
    messages.length !== local.messages.length ||
    messages.some(
      (message, index) =>
        message.id !== local.messages[index]?.id || message.content !== local.messages[index]?.content
    )
  if (changed) set({ activeSession: { ...local, messages } })
}

export const useAppStore = create<AppState>((set, get) => ({
  ...initialState,

  resetAuth: (message) => {
    const { run, sessionRevision } = get()
    run?.controller.abort()
    set({
      ...initialState,
      authStatus: 'unauthenticated',
      authNotice: message ?? null,
      sessionRevision: sessionRevision + 1
    })
  },

  refreshSessions: async () => {
    const sessions = await window.coza.sessions.list()
    if (get().authStatus === 'authenticated') set({ sessions })
  },

  newSession: async (workspaceRoot) => {
    const request = get().sessionRevision + 1
    set({ sessionRevision: request })
    const session = await window.coza.sessions.create(workspaceRoot)
    if (request === get().sessionRevision && get().authStatus === 'authenticated') {
      const sameProject = get().activeSession?.workspaceRoot === session.workspaceRoot
      // 主进程的文件类接口读的是 settings.workspaceRoot，切项目时要同步过去
      const settings =
        session.workspaceRoot && session.workspaceRoot !== get().settings?.workspaceRoot
          ? await window.coza.settings.save({ workspaceRoot: session.workspaceRoot })
          : get().settings
      set({
        activeSession: session,
        settings,
        notice: null,
        attachments: [],
        ...(sameProject ? {} : { tabs: [], activePath: null })
      })
    }
    await get().refreshSessions()
  },

  createProject: async () => {
    const picked = await window.coza.workspace.pick()
    if (!picked) return
    const request = get().sessionRevision + 1
    set({ sessionRevision: request })
    const [session, recent, settings] = await Promise.all([
      window.coza.sessions.create(picked.root),
      window.coza.workspace.recent(),
      window.coza.settings.save({ workspaceRoot: picked.root })
    ])
    if (request !== get().sessionRevision || get().authStatus !== 'authenticated') return
    set({
      activeSession: session,
      settings,
      recent,
      notice: null,
      attachments: [],
      tabs: [],
      activePath: null
    })
    await get().refreshSessions()
  },

  renameProject: async (root, name) => {
    const recent = await window.coza.workspace.rename(root, name)
    set({ recent })
  },

  removeProject: async (root) => {
    const targets = get().sessions.filter((session) => session.workspaceRoot === root)
    const activeRemoved = Boolean(get().activeSession && get().activeSession?.workspaceRoot === root)
    const run = get().run
    if (run?.sessionId && targets.some((session) => session.id === run.sessionId)) {
      run.controller.abort()
      set({ run: null })
    }
    let sessions = get().sessions
    for (const session of targets) {
      sessions = await window.coza.sessions.remove(session.id)
      void deleteAgentSession(session.id).catch(() => {})
    }
    const recent = await window.coza.workspace.remove(root)
    set({
      sessions,
      recent,
      ...(activeRemoved ? { activeSession: null, tabs: [], activePath: null, attachments: [] } : {})
    })
    if (activeRemoved && sessions.length) await get().openSession(sessions[0].id)
  },

  openSession: async (id) => {
    if (get().activeSession?.id === id) return
    const request = get().sessionRevision + 1
    set({ sessionRevision: request })
    const session = await window.coza.sessions.get(id)
    if (session && request === get().sessionRevision && get().authStatus === 'authenticated') {
      const sameProject = get().activeSession?.workspaceRoot === session.workspaceRoot
      const settings =
        session.workspaceRoot && session.workspaceRoot !== get().settings?.workspaceRoot
          ? await window.coza.settings.save({ workspaceRoot: session.workspaceRoot })
          : get().settings
      set({
        activeSession: session,
        settings,
        notice: null,
        attachments: [],
        ...(sameProject ? {} : { tabs: [], activePath: null })
      })
      void syncSessionHistory(id, session, request)
    }
  },

  removeSession: async (id) => {
    const run = get().run
    if (run?.sessionId === id) run.controller.abort()
    const removedRoot = get().sessions.find((session) => session.id === id)?.workspaceRoot ?? undefined
    const sessions = await window.coza.sessions.remove(id)
    // 本地删成功后同步删除服务端会话；服务端不可用时不影响本地操作
    void deleteAgentSession(id).catch(() => {})
    if (get().authStatus !== 'authenticated') return
    set((state) => ({
      sessions,
      run: state.run?.sessionId === id ? null : state.run
    }))
    if (get().activeSession?.id === id) {
      if (sessions.length) {
        const next = sessions.find((item) => item.workspaceRoot === removedRoot) ?? sessions[0]
        await get().openSession(next.id)
      } else {
        // 允许删空：没有会话时回到空状态，不再自动补一个
        set({ activeSession: null, tabs: [], activePath: null, attachments: [] })
      }
    }
  },

  patchSettings: async (patch) => {
    const settings = await window.coza.settings.save(patch)
    set({ settings })
    const active = get().activeSession
    if (active && patch.workspaceRoot !== undefined) {
      set({ activeSession: { ...active, workspaceRoot: patch.workspaceRoot } })
    }
  },

  openFile: async (path) => {
    if (get().tabs.some((tab) => tab.path === path)) {
      set({ activePath: path })
      return
    }
    try {
      const file = await window.coza.workspace.readFile(path)
      set((state) => ({
        tabs: state.tabs.some((tab) => tab.path === file.path) ? state.tabs : [...state.tabs, file],
        activePath: file.path
      }))
    } catch (error) {
      set({ notice: { type: 'error', text: error instanceof Error ? error.message : '读取文件失败' } })
    }
  },

  closeFile: (path) => {
    set((state) => {
      const index = state.tabs.findIndex((tab) => tab.path === path)
      if (index < 0) return state
      const tabs = state.tabs.filter((tab) => tab.path !== path)
      const activePath =
        state.activePath === path ? tabs[Math.min(index, tabs.length - 1)]?.path ?? null : state.activePath
      return { tabs, activePath }
    })
  },

  setActiveFile: (path) => set({ activePath: path })
}))
