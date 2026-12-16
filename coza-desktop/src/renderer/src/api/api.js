export const api = {
  auth: {
    login: '/api/auth/login',
    me: '/api/auth/me'
  },
  assistant: {
    stream: '/v1/assistant/stream'
  },
  agentSession: {
    /** @param {string} id */
    detail: (id) => '/api/agent/sessions/' + encodeURIComponent(id),
    /** @param {string} id */
    remove: (id) => '/api/agent/sessions/' + encodeURIComponent(id)
  },
  agent: {
    /** 创建或复用会话（幂等，id 由客户端传入） */
    sessions: '/api/agent/sessions',
    /** @param {string} sessionId */
    createRun: (sessionId) =>
      '/api/agent/sessions/' + encodeURIComponent(sessionId) + '/runs',
    /** @param {string} runId */
    toolResult: (runId) => '/api/agent/runs/' + encodeURIComponent(runId) + '/tool-result',
    /** @param {string} runId */
    cancel: (runId) => '/api/agent/runs/' + encodeURIComponent(runId) + '/cancel',
    /** @param {string} runId */
    run: (runId) => '/api/agent/runs/' + encodeURIComponent(runId),
    /** @param {string} runId 后台运行的事件重放，按 seq 游标补齐 */
    runEvents: (runId, after = 0) =>
      '/api/agent/runs/' +
      encodeURIComponent(runId) +
      '/events?after=' +
      encodeURIComponent(String(after))
  },
  rag: {
    documents: '/api/rag/documents',
    /** @param {string} id */
    document: (id) => `/api/rag/documents/${encodeURIComponent(id)}`,
    upload: '/api/rag/upload',
    /** @param {string} jobId */
    uploadStatus: (jobId) => `/api/rag/upload/${encodeURIComponent(jobId)}`,
    clear: '/api/rag/clear'
  }
}
