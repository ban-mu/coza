import { create } from 'zustand'
import type { RecentWorkspaceInfo } from '@shared/api'
import type {
  AppSettings,
  AssistantStage,
  AuthSession,
  FileAttachment,
  Session,
  SessionMeta,
  WorkspaceFileContent
} from '@shared/types'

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
  /** 服务端工具调用轨迹，仅在本轮生成期间展示 */
  tools: Array<{ name: string; args: string }>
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
  /** 代码预览面板 */
  preview: WorkspaceFileContent | null
  notice: { type: 'error' | 'info'; text: string } | null

  resetAuth: (message?: string) => void
  refreshSessions: () => Promise<void>
  newSession: () => Promise<void>
  openSession: (id: string) => Promise<void>
  removeSession: (id: string) => Promise<void>
  patchSettings: (patch: Partial<AppSettings>) => Promise<void>
  pickWorkspace: () => Promise<void>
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
  preview: null as WorkspaceFileContent | null,
  notice: null as AppState['notice']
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
    const sessions = await window.coast.sessions.list()
    if (get().authStatus === 'authenticated') set({ sessions })
  },

  newSession: async () => {
    const request = get().sessionRevision + 1
    set({ sessionRevision: request })
    const session = await window.coast.sessions.create()
    if (request === get().sessionRevision && get().authStatus === 'authenticated') {
      set({ activeSession: session, notice: null, attachments: [], preview: null })
    }
    await get().refreshSessions()
  },

  openSession: async (id) => {
    if (get().activeSession?.id === id) return
    const request = get().sessionRevision + 1
    set({ sessionRevision: request })
    const session = await window.coast.sessions.get(id)
    if (session && request === get().sessionRevision && get().authStatus === 'authenticated') {
      set({ activeSession: session, notice: null, attachments: [], preview: null })
    }
  },

  removeSession: async (id) => {
    const run = get().run
    if (run?.sessionId === id) run.controller.abort()
    const sessions = await window.coast.sessions.remove(id)
    if (get().authStatus !== 'authenticated') return
    set((state) => ({
      sessions,
      run: state.run?.sessionId === id ? null : state.run
    }))
    if (get().activeSession?.id === id) {
      if (sessions.length) await get().openSession(sessions[0].id)
      else await get().newSession()
    }
  },

  patchSettings: async (patch) => {
    const settings = await window.coast.settings.save(patch)
    set({ settings })
    const active = get().activeSession
    if (active && patch.workspaceRoot !== undefined) {
      set({ activeSession: { ...active, workspaceRoot: patch.workspaceRoot } })
    }
  },

  pickWorkspace: async () => {
    const picked = await window.coast.workspace.pick()
    if (!picked) return
    const recent = await window.coast.workspace.recent()
    const settings = await window.coast.settings.get()
    const active = get().activeSession
    set({
      recent,
      settings,
      activeSession: active ? { ...active, workspaceRoot: picked.root } : active
    })
  }
}))
