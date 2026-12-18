export const ASSISTANT_INPUT_LIMIT = 200_000

export type AssistantStage = 'preparing' | 'generating' | 'working' | 'reconnecting'
export type MessageStatus = 'done' | 'error' | 'aborted'

export interface RunMetrics {
  tokens: number
  inputTokens: number
  outputTokens: number
  timeCost: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: number
  status?: MessageStatus
  error?: string
  metrics?: RunMetrics
  /** 用户本轮引用的工作区文件（只存元信息，内容由主进程按需读取） */
  attachments?: FileAttachment[]
}

export interface Session {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  workspaceRoot: string | null
  messages: ChatMessage[]
}

export interface SessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messageCount: number
  /** 会话所属项目（工作区根目录），用于侧栏按项目分组 */
  workspaceRoot: string | null
}

export interface GatewayUser {
  id?: number
  username: string
  displayName: string
  role: string
  tokenQuota: number
  tokensUsed: number
}

export interface AuthSession {
  user: GatewayUser
  expiresAt: number | null
}

export interface AppSettings {
  workspaceRoot: string | null
  runTimeoutMs: number
  /** 是否允许服务端检索知识库并调用工具；关闭后直接走模型自身知识 */
  useKnowledgeBase: boolean
  /** 是否允许模型调用本地工作区工具（列目录/读文件/搜索）；开启后走 Agent 单步协议 */
  localTools: boolean
}

/** 工具调用在界面上的三种状态 */
export type RunToolStatus = 'running' | 'success' | 'error'

/** 本轮工具调用轨迹，只在生成期间展示，不落库 */
export interface RunToolTrace {
  /** 服务端下发的调用 ID，用它对同一次调用做状态更新 */
  callId: string
  name: string
  /** 参数 JSON 字符串，用于鼠标悬停展示 */
  args: string
  status: RunToolStatus
  /** 成功时回传给模型的结果摘要 */
  preview?: string
  /** 失败原因，原样展示给用户 */
  error?: string
  /** 执行耗时（毫秒） */
  durationMs?: number
}

export type AgentEvent =
  | { type: 'run:start'; runId: string; session: Session }
  | { type: 'run:status'; runId: string; stage: AssistantStage }
  | { type: 'run:delta'; runId: string; text: string }
  | {
      type: 'run:tool'
      runId: string
      callId: string
      name: string
      args: string
      status: RunToolStatus
      preview?: string
      error?: string
      durationMs?: number
    }
  | { type: 'run:end'; runId: string; session: Session; persistenceError?: string }

export type SendPayload = {
  sessionId: string
  /** 本轮引用的工作区文件，主进程会重新校验并读取内容 */
  files?: FileAttachment[]
} & ({ text: string } | { retry: true })

export interface AssistantRequest {
  /** 会话 ID；历史消息由服务端按此 ID 读取，不再随请求携带 */
  session_id: string
  /** 本轮新增提问（含附件上下文） */
  message: string
  /** 本轮提问 ID，服务端用于重试/重复投递的幂等判断 */
  client_message_id: string
  /** 客户端时间（毫秒），服务端落库时会归一化 */
  created_at: number
  memory: string
  use_rag: boolean
}

export interface PreparedChat {
  session: Session
  questionId: string
  request: AssistantRequest
  timeoutMs: number
}

/** 服务端按会话 ID 返回的历史消息，kind 与 agent_messages 表一致 */
export interface AgentSessionMessage {
  seq: number
  kind: 'human' | 'ai' | 'tool' | 'system'
  content: string
  /** 用户提问 ID，助手消息为空；用于和本地消息去重 */
  clientMessageId: string | null
  /** Unix 秒 */
  createdAt: number
  toolCalls: Array<{ id?: string; name?: string; args?: unknown }>
}

export interface AgentSessionDetail {
  id: string
  title: string
  messages: AgentSessionMessage[]
  page: { afterSeq: number; limit: number; hasMore: boolean }
}

export interface ChatResult {
  sessionId: string
  questionId: string
  content: string
  status: MessageStatus
  error?: string
  metrics?: RunMetrics
}

export interface FileAttachment {
  /** 相对工作区根目录的路径 */
  path: string
  name: string
  size?: number
}

export interface WorkspaceFileContent extends FileAttachment {
  size: number
  content: string
  language: string
  /** 文件超过预览上限，只返回了前半部分 */
  truncated: boolean
}

export interface WorkspaceInfo {
  root: string
  name: string
}

/** 模型写盘请求：replace 精确替换一段内容，create 新建文件 */
export interface WorkspaceWriteRequest {
  path: string
  mode: 'replace' | 'create'
  oldString?: string
  newString: string
}

/** 写盘预览结果：diff 供审批弹窗渲染，写入成功后返回同一份 */
export interface WorkspaceWritePreview {
  path: string
  diff: string
  additions: number
  deletions: number
  created: boolean
}

export interface FileNode {
  name: string
  path: string
  type: 'dir' | 'file'
  size?: number
}

export interface RagDocMeta {
  id: string
  name: string
  source: string
  chunks: number
  chars: number
  addedAt: number
}

/* ===================== Agent 单步协议（/api/agent）===================== */

export interface AgentRunRequest {
  message: string
  use_rag: boolean
  memory: string
  /** plan：只读产出改动方案；execute：用户确认方案后放开写工具 */
  mode?: 'plan' | 'execute'
  /** 执行阶段走后台运行 + 事件重放，避免长任务挂死在一条连接上 */
  background?: boolean
  /** 客户端提问 ID：同一条提问重发时服务端复用原运行，不重复执行 */
  client_message_id?: string
  /** 两阶段改造：执行运行指回它对应的方案运行 */
  parent_run_id?: string
}
/**
 * Agent 运行事件。
 *
 * 与服务端 agent_runtime.run_events 的 yield 一一对应：
 *   run:start / status / delta / tool_call / tool_result / tool_request /
 *   approval_request / awaiting_tool / plan_ready / metrics / done / error
 *
 * 与 assistant 链路的关键差异：收到 tool_request + awaiting_tool 后流就结束了，
 * 客户端执行完本地工具要用 POST tool-result 换一条新流继续。
 * 其中 requiresApproval 的工具（读文件 / 执行命令 / 改代码）必须由用户确认后才执行。
 */
export type AgentRunEvent =
  | { type: 'run:start'; runId: string; sessionId: string }
  | { type: 'status'; stage: AssistantStage; step?: number }
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; callId: string; name: string; args: unknown; source: 'server' }
  | { type: 'tool_result'; callId: string; name: string; preview: string; source: 'server' }
  | {
      /** 方案阶段结束：模型提交了改动方案，等用户确认后再进入执行阶段 */
      type: 'plan_ready'
      runId: string
      plan: string
    }
  | {
      type: 'tool_request'
      runId: string
      callId: string
      name: string
      args: Record<string, unknown>
      /** true 表示该工具属于敏感操作，执行前需要人工审批 */
      requiresApproval?: boolean
    }
  | {
      /** 审批请求：客户端弹确认框，用户的选择随 tool-result 的 approved 回传 */
      type: 'approval_request'
      runId: string
      callId: string
      name: string
      args: Record<string, unknown>
      reason: string
    }
  | {
      type: 'awaiting_tool'
      runId: string
      /** 仅含标识，args 已通过前面的 tool_request 逐个下发 */
      pending: Array<{ callId: string; name: string; requiresApproval?: boolean }>
    }
  | {
      type: 'metrics'
      inputTokens: number
      outputTokens: number
      tokens: number
      timeCost: number
      steps: number
    }
  | { type: 'done'; runId: string; status: 'completed' | 'cancelled' }
  | { type: 'error'; code: string; message?: string }
