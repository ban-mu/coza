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
