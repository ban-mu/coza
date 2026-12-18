import type {
  AppSettings,
  ChatResult,
  FileNode,
  PreparedChat,
  SendPayload,
  Session,
  SessionMeta,
  WorkspaceFileContent,
  WorkspaceWritePreview,
  WorkspaceWriteRequest
} from './types'

/**
 * 主进程通过 app:getVersion / app:getPath 等返回的应用信息。
 */
export interface AppInfo {
  version: string          // 应用版本号（来自 package.json）
  electron: string         // Electron 版本
  node: string             // 内置 Node 版本
  userData: string         // 用户数据目录（%AppData%\coza-desktop）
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
 * `window.coza` 的完整接口契约。
 *
 * 这是渲染进程（React）访问系统能力的**唯一入口**，
 * 由 preload 脚本通过 contextBridge 暴露。
 *
 * 设计原则：
 *   - 渲染进程永远不直接接触 Node API（fs / child_process 等）。
 *   - 所有方法返回 Promise（IPC invoke 天然异步）。
 *   - 按功能域分组命名，和 shared/ipc.ts 的通道常量一一对应。
 */
export interface CozaApi {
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

  /** 网关 JWT 的本机持久化，由主进程使用 safeStorage。 */
  auth: {
    getToken(): Promise<string>
    setToken(token: string): Promise<void>
  }

  /** 工作区（主进程弹系统目录选择框，渲染进程无法直接访问文件系统） */
  workspace: {
    pick(): Promise<{ root: string; name: string } | null> // null 表示用户取消
    recent(): Promise<RecentWorkspaceInfo[]>
    /** 重命名项目（只改展示名，不动磁盘目录） */
    rename(root: string, name: string): Promise<RecentWorkspaceInfo[]>
    /** 从项目列表移除（会话由调用方删除） */
    remove(root: string): Promise<RecentWorkspaceInfo[]>
    /** 列出某目录的直接子项（相对路径，'' 表示根目录），供文件树惰性展开 */
    tree(relPath: string): Promise<FileNode[]>
    /** 读取工作区内文本文件；可选行区间（1 起始、含端点），用于模型按需读取 */
    readFile(
      relPath: string,
      range?: { startLine?: number; endLine?: number }
    ): Promise<WorkspaceFileContent>
    /** 递归列出目录结构（文本形式），供模型工具 list_workspace_dir 使用 */
    list(relPath?: string, depth?: number): Promise<string>
    /** 按关键词搜索文件内容，返回「路径:行号: 内容」文本，供模型工具 search_workspace 使用 */
    search(query: string, relPath?: string, maxResults?: number): Promise<string>
    /** 在 PowerShell 中执行一条命令，cwd 限定在工作区内，供模型工具 run_shell_command 使用 */
    shell(command: string, cwd?: string): Promise<string>
    /** 计算写操作将产生的 diff（不落盘），供审批弹窗展示 */
    previewWrite(request: WorkspaceWriteRequest): Promise<WorkspaceWritePreview>
    /** 校验通过后真正写入/新建文件，返回同一份 diff */
    applyWrite(request: WorkspaceWriteRequest): Promise<WorkspaceWritePreview>
  }

  /**
   * 敏感操作的人工审批。
   * 读文件、执行命令这类动作由主进程弹系统确认框，用户点「允许」才继续。
   */
  dialog: {
    confirm(options: { title: string; detail?: string }): Promise<boolean>
  }

  /** 会话 CRUD */
  sessions: {
    list(): Promise<SessionMeta[]>
    create(workspaceRoot?: string): Promise<Session>
    get(id: string): Promise<Session | null>
    remove(id: string): Promise<SessionMeta[]> // 返回删除后的列表
  }

  /** 对话所需的本地文件读取及会话持久化。 */
  chat: {
    prepare(payload: SendPayload): Promise<PreparedChat>
    complete(result: ChatResult): Promise<Session | null>
  }

  /** 长期记忆（用户偏好 / 项目背景），由服务端用于组装对话上下文 */
  memory: {
    get(): Promise<string>
    save(text: string): Promise<boolean>
  }
}
