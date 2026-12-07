import { create } from 'zustand'
import * as auth from '../api/auth'
import { runAssistant } from './runAssistant'
import type { RecentWorkspaceInfo } from '@shared/api'
import type {
  AgentEvent,
  AppSettings,
  ChatMessage,
  AssistantStage,
  AuthSession,
  FileAttachment,
  SendPayload,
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

let navigation = 0

interface AppState {
  authStatus: 'checking' | 'unauthenticated' | 'authenticated'
  authSession: AuthSession | null
  loginBusy: boolean
  loginError: string | null
  ready: boolean
  settings: AppSettings | null
  sessions: SessionMeta[]
  activeSession: Session | null
  recent: RecentWorkspaceInfo[]
  run: ActiveRun | null
  draft: string
  setDraft: (draft: string) => void
  /** 本轮引用的工作区文件（只存元信息） */
  attachments: FileAttachment[]
  /** 代码预览面板 */
  preview: WorkspaceFileContent | null
  openPreview: (path: string) => Promise<void>
  closePreview: () => void
  referencePreview: () => void
  removeAttachment: (path: string) => void
  notice: { type: 'error' | 'info'; text: string } | null
  settingsOpen: boolean

  bootstrap: () => Promise<void>
  login: (credentials: { username: string; password: string }) => Promise<void>
  logout: () => Promise<void>
  handleUnauthorized: (payload: { reason?: string; message?: string }) => void
  loadAuthenticatedData: () => Promise<void>
  refreshSessions: () => Promise<void>
  newSession: () => Promise<void>
  openSession: (id: string) => Promise<void>
  removeSession: (id: string) => Promise<void>
  send: (text: string) => Promise<void>
  retry: () => Promise<void>
  abort: () => Promise<void>
  patchSettings: (patch: Partial<AppSettings>) => Promise<void>
  pickWorkspace: () => Promise<void>
  handleEvent: (event: AgentEvent) => void
  setSettingsOpen: (open: boolean) => void
  clearNotice: () => void
}

const initialState = {
  authStatus: 'checking' as AppState['authStatus'],
  authSession: null as AuthSession | null,
  loginBusy: false,
  loginError: null as string | null,
  ready: false,
  settings: null,
  sessions: [] as SessionMeta[],
  activeSession: null as Session | null,
  recent: [] as RecentWorkspaceInfo[],
  run: null as ActiveRun | null,
  draft: '',
  attachments: [] as FileAttachment[],
  preview: null as WorkspaceFileContent | null,
  notice: null as AppState['notice'],
  settingsOpen: false
}

const loggedOutState = (loginError: string | null = null): Partial<AppState> => ({
  ...initialState,
  authStatus: 'unauthenticated',
  loginError
})

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback

/** “读取 finance.js”“打开 src/main.ts 解释一下” 这类快捷指令 */
const READ_COMMAND =
  /^(?:请|帮我|麻烦)?\s*(?:读取|打开|查看|看一下|read|open)\s*(?:根目录下?的?|项目里的?|当前目录的?)?\s*[`"']?([^\s`"'，。；、]+)[`"']?\s*([\s\S]*)$/i

function parseReadCommand(text: string): { path: string; rest: string } | null {
  const match = READ_COMMAND.exec(text.trim())
  if (!match) return null
  const path = match[1].replace(/[，。；、]+$/, '').replace(/文件$/, '')
  // 只把像文件路径的片段当路径，避免“读取当前项目逻辑”被误判
  if (!/[\\/]|\.[a-z0-9]{1,10}$/i.test(path)) return null
  const rest = (match[2] ?? '').trim().replace(/^文件\s*/, '').replace(/^[，。；、\s]+/, '')
  return { path, rest }
}

export const useAppStore = create<AppState>((set, get) => ({
  ...initialState,
  setDraft: (draft) => set({ draft }),

  openPreview: async (path) => {
    try {
      set({ preview: await window.coast.workspace.readFile(path) })
    } catch (error) {
      set({ notice: { type: 'error', text: errorMessage(error, '读取文件失败') } })
    }
  },

  closePreview: () => set({ preview: null }),

  referencePreview: () => {
    const { preview, attachments } = get()
    if (!preview) return
    if (attachments.some((file) => file.path === preview.path)) {
      set({ notice: { type: 'info', text: '该文件已在引用列表中' } })
      return
    }
    if (attachments.length >= 5) {
      set({ notice: { type: 'error', text: '单轮最多引用 5 个文件' } })
      return
    }
    set({
      attachments: [...attachments, { path: preview.path, name: preview.name, size: preview.size }]
    })
  },

  removeAttachment: (path) =>
    set({ attachments: get().attachments.filter((file) => file.path !== path) }),

  bootstrap: async () => {
    set({ authStatus: 'checking', loginError: null, ready: false })
    try {
      const authSession = await auth.restoreSession()
      if (!authSession) {
        set(loggedOutState())
        return
      }
      set({ authStatus: 'authenticated', authSession })
      await get().loadAuthenticatedData()
    } catch (error) {
      set(loggedOutState(errorMessage(error, '无法连接 Coast 企业网关，请检查网络后重试')))
    }
  },

  login: async (credentials) => {
    if (get().loginBusy) return
    set({ loginBusy: true, loginError: null })
    try {
      const authSession = await auth.login(credentials)
      set({ authStatus: 'authenticated', authSession, loginError: null })
      await get().loadAuthenticatedData()
      set({ loginBusy: false })
    } catch (error) {
      set(loggedOutState(errorMessage(error, '登录失败，请检查账号、密码和网络连接')))
    }
  },

  logout: async () => {
    get().run?.controller.abort()
    let loginError: string | null = null
    try {
      await auth.logout()
    } catch (error) {
      loginError = errorMessage(error, '无法清除已保存的登录凭据')
    }
    set(loggedOutState(loginError))
  },

  handleUnauthorized: (payload) => {
    get().run?.controller.abort()
    set(loggedOutState(payload.message ?? '登录会话已失效，请重新登录'))
  },

  loadAuthenticatedData: async () => {
    set({ ready: false })
    const [settings, sessions, recent] = await Promise.all([
      window.coast.settings.get(),
      window.coast.sessions.list(),
      window.coast.workspace.recent()
    ])
    if (get().authStatus !== 'authenticated') return
    set({ ready: true, settings, sessions, recent })
    if (sessions.length) await get().openSession(sessions[0].id)
  },

  refreshSessions: async () => {
    const sessions = await window.coast.sessions.list()
    if (get().authStatus === 'authenticated') set({ sessions })
  },

  newSession: async () => {
    const request = ++navigation
    const session = await window.coast.sessions.create()
    if (request === navigation && get().authStatus === 'authenticated') {
      set({ activeSession: session, notice: null, attachments: [], preview: null })
    }
    await get().refreshSessions()
  },

  openSession: async (id) => {
    if (get().activeSession?.id === id) return
    const request = ++navigation
    const session = await window.coast.sessions.get(id)
    if (session && request === navigation && get().authStatus === 'authenticated') {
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

  send: async (text) => {
    if (!text.trim()) return
    let question = text
    const files = [...get().attachments]
    const command = parseReadCommand(text)
    if (command) {
      try {
        const file = await window.coast.workspace.readFile(command.path)
        if (!files.some((item) => item.path === file.path)) {
          if (files.length >= 5) {
            set({ notice: { type: 'error', text: '单轮最多引用 5 个文件' } })
            return
          }
          files.push({ path: file.path, name: file.name, size: file.size })
        }
        question = command.rest || `请解释文件 ${file.name} 的主要内容、结构和关键逻辑。`
      } catch (error) {
        set({ notice: { type: 'error', text: errorMessage(error, `读取 ${command.path} 失败`) } })
        return
      }
      if (files.length !== get().attachments.length) set({ attachments: files })
    }
    await startRun(get, set, { text: question })
  },

  retry: async () => {
    if (get().activeSession) await startRun(get, set, { retry: true })
  },

  abort: async () => {
    const run = get().run
    if (!run || run.stage === 'sending' || run.stage === 'stopping') return
    set({ run: { ...run, stage: 'stopping' } })
    run.controller.abort()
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
  },

  handleEvent: (event) => {
    const state = get()
    if (state.authStatus !== 'authenticated' || state.run?.id !== event.runId) return
    const run = state.run
    if (!run) return
    switch (event.type) {
      case 'run:start':
        set({
          run: { ...run, sessionId: event.session.id, stage: 'preparing' },
          activeSession: state.activeSession?.id === event.session.id ? event.session : state.activeSession
        })
        break
      case 'run:status':
        if (run.stage !== 'stopping') set({ run: { ...run, stage: event.stage } })
        break
      case 'run:delta':
        set({
          run: {
            ...run,
            text: run.text + event.text,
            firstTokenAt: run.firstTokenAt ?? (event.text ? Date.now() : null)
          }
        })
        break
      case 'run:tool':
        set({
          run: {
            ...run,
            tools: [...run.tools.slice(-7), { name: event.name, args: event.args }]
          }
        })
        break
      case 'run:end':
        set({
          run: null,
          activeSession: state.activeSession?.id === event.session.id ? event.session : state.activeSession,
          notice: event.persistenceError ? { type: 'error', text: event.persistenceError } : state.notice
        })
        void get().refreshSessions()
        break
    }
  },

  setSettingsOpen: (open) => set({ settingsOpen: open }),
  clearNotice: () => set({ notice: null })
}))

async function startRun(
  get: () => AppState,
  set: (patch: Partial<AppState>) => void,
  input: { text: string } | { retry: true }
): Promise<void> {
  if (get().run || get().authStatus !== 'authenticated') return
  const id = crypto.randomUUID()
  const controller = new AbortController()
  const attachments = get().attachments
  let session = get().activeSession
  const request = navigation
  const draft = 'text' in input && input.text === get().draft ? input.text : ''
  const startedAt = Date.now()
  set({
    run: {
      id,
      controller,
      sessionId: session?.id ?? null,
      stage: 'sending',
      text: '',
      startedAt,
      firstTokenAt: null,
      tools: []
    },
    draft: draft ? '' : get().draft,
    notice: null
  })
  try {
    if (!session) {
      session = await window.coast.sessions.create()
      if (get().run?.id !== id) return
      if (request === navigation) set({ activeSession: session })
      set({
        run: {
          id,
          controller,
          sessionId: session.id,
          stage: 'sending',
          text: '',
          startedAt,
          firstTokenAt: null,
          tools: []
        }
      })
    }
    const payload: SendPayload = 'text' in input
      ? {
          text: input.text,
          sessionId: session.id,
          files: attachments
        }
      : { retry: true, sessionId: session.id }
    const prepared = await window.coast.chat.prepare(payload)
    const emit = get().handleEvent
    if ('text' in input && get().run?.id === id && get().attachments === attachments) {
      set({ attachments: [] })
    }
    emit({ type: 'run:start', runId: id, session: prepared.session })
    const result = await runAssistant(id, prepared, controller, emit)
    let completed: Session | null
    let persistenceError: string | undefined
    try {
      completed = await window.coast.chat.complete(result)
    } catch {
      const reply: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'assistant',
        createdAt: Date.now(),
        content: result.content,
        status: result.status,
        error: result.error,
        metrics: result.metrics
      }
      completed = { ...prepared.session, messages: [...prepared.session.messages, reply] }
      persistenceError = '这轮回复未能保存到磁盘，关闭应用前可以先复制内容。'
    }
    if (!completed) {
      if (get().run?.id === id) set({ run: null })
      return
    }
    emit({ type: 'run:end', runId: id, session: completed, persistenceError })
  } catch (error) {
    if (get().run?.id !== id) return
    set({
      run: null,
      draft: get().draft || draft,
      notice: { type: 'error', text: errorMessage(error, '消息发送失败。') }
    })
  }
}
