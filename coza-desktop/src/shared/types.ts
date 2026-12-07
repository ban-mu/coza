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
}

export type AgentEvent =
  | { type: 'run:start'; runId: string; session: Session }
  | { type: 'run:status'; runId: string; stage: AssistantStage }
  | { type: 'run:delta'; runId: string; text: string }
  | { type: 'run:tool'; runId: string; name: string; args: string }
  | { type: 'run:end'; runId: string; session: Session; persistenceError?: string }

export type SendPayload = {
  sessionId: string
  /** 本轮引用的工作区文件，主进程会重新校验并读取内容 */
  files?: FileAttachment[]
} & ({ text: string } | { retry: true })

export interface AssistantRequest {
  message: string
  history: Array<{ role: ChatMessage['role']; content: string }>
  memory: string
  use_rag: boolean
}

export interface PreparedChat {
  session: Session
  questionId: string
  request: AssistantRequest
  timeoutMs: number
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

/** 渲染进程网络请求调试记录（仅开发模式采集）。 */
export interface NetLogEntry {
  id: string
  /** 业务标签，如「助手对话」「登录」 */
  label: string
  method: string
  url: string
  /** 请求体（已脱敏、超长截断） */
  requestBody?: string
  status?: number
  ok?: boolean
  error?: string
  startedAt: number
  /** 收到响应头的耗时 */
  headersMs?: number
  /** 首个响应数据块（SSE 首字）的耗时 */
  firstByteMs?: number
  /** 请求总耗时 */
  totalMs?: number
  /** SSE 帧数（普通请求为空） */
  chunks?: number
  /** 累计响应字节数 */
  bytes?: number
  /** 响应内容预览（截断） */
  responsePreview?: string
  /** 请求仍在进行中 */
  pending?: boolean
}
