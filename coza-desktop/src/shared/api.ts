import type {
  AgentEvent,
  AppSettings,
  AuthSession,
  FileNode,
  NetLogEntry,
  RagDocMeta,
  SendPayload,
  Session,
  SessionMeta,
  WorkspaceFileContent
} from './types'

/**
 * 主进程通过 app:getVersion / app:getPath 等返回的应用信息。
 */
export interface AppInfo {
  version: string          // 应用版本号（来自 package.json）
  electron: string         // Electron 版本
  node: string             // 内置 Node 版本
  userData: string         // 用户数据目录（%AppData%\coast-desktop）
}

/**
 * 最近工作区条目。
 */
export interface RecentWorkspaceInfo {
  root: string      // 工作区绝对路径
  name: string      // 目录名（用于显示）
  openedAt: number  // 最后打开时间戳
}

/**
 * `window.coast` 的完整接口契约。
 *
 * 这是渲染进程（React）访问系统能力的**唯一入口**，
 * 由 preload 脚本通过 contextBridge 暴露。
 *
 * 设计原则：
 *   - 渲染进程永远不直接接触 Node API（fs / child_process 等）。
 *   - 所有方法返回 Promise（IPC invoke 天然异步）。
 *   - 订阅类方法（onEvent / onRequest）返回 unsubscribe 函数，
 *     需在组件卸载时调用，避免内存泄漏。
 *   - 按功能域分组命名，和 shared/ipc.ts 的通道常量一一对应。
 */
export interface CoastApi {
  /** 窗口控制（对应无边框窗口的最小化/最大化/关闭按钮） */
  window: {
    minimize(): Promise<void>
    toggleMaximize(): Promise<boolean> // 返回最大化后的状态
    close(): Promise<void>
  }

  /** 应用元信息 */
  app: {
    info(): Promise<AppInfo>
  }

  /**
   * 全局设置（持久化在 userData/settings.json）。
   * save 走合并策略：只更新传入的字段，保留其余字段。
   */
  settings: {
    get(): Promise<AppSettings>
    save(patch: Partial<AppSettings>): Promise<AppSettings>
  }

  /**
   * 统一企业网关认证。JWT 只保存在主进程 safeStorage，
   * 渲染层只能得到用户资料与到期时间，不能读取令牌或配置厂商 Key。
   */
  auth: {
    login(payload: { username: string; password: string }): Promise<AuthSession>
    session(): Promise<AuthSession | null>
    logout(): Promise<void>
    onUnauthorized(
      listener: (payload: { reason?: string; message?: string }) => void
    ): () => void
  }

  /** 工作区（主进程弹系统目录选择框，渲染进程无法直接访问文件系统） */
  workspace: {
    pick(): Promise<{ root: string; name: string } | null> // null 表示用户取消
    recent(): Promise<RecentWorkspaceInfo[]>
    /** 列出某目录的直接子项（相对路径，'' 表示根目录），供文件树惰性展开 */
    tree(relPath: string): Promise<FileNode[]>
    /** 读取工作区内文本文件，用于代码预览或附加到对话；主进程会做越界与敏感文件校验 */
    readFile(relPath: string): Promise<WorkspaceFileContent>
  }

  /** 会话 CRUD */
  sessions: {
    list(): Promise<SessionMeta[]>
    create(): Promise<Session>
    get(id: string): Promise<Session | null>
    remove(id: string): Promise<SessionMeta[]> // 返回删除后的列表
  }

  chat: {
    send(payload: SendPayload): Promise<{ ok: boolean; error?: string }>
    abort(runId: string): Promise<boolean>
    onEvent(listener: (event: AgentEvent) => void): () => void
  }

  /** 企业知识库：切分、向量化、召回均在 coza-server，客户端只负责上传与展示 */
  rag: {
    list(): Promise<RagDocMeta[]>
    /** 弹系统文件选择框，上传文档到服务端并等待入库完成 */
    import(): Promise<{ ok: boolean; message: string; docs: RagDocMeta[] }>
    remove(id: string): Promise<RagDocMeta[]>
    clear(): Promise<RagDocMeta[]>
  }

  /** 长期记忆（用户偏好 / 项目背景），由服务端用于组装对话上下文 */
  memory: {
    get(): Promise<string>
    save(text: string): Promise<boolean>
  }

  /**
   * 开发调试：主进程网络请求记录。
   * 生产构建下 list 返回空数组、不采集也不写文件。
   */
  netlog: {
    list(): Promise<NetLogEntry[]>
    clear(): Promise<void>
    /** 请求新建/更新时推送（同一 id 会多次推送，按 id 合并） */
    onEntry(listener: (entry: NetLogEntry) => void): () => void
  }
}
