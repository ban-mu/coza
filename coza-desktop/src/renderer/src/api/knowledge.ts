import type { RagDocMeta } from '@shared/types'
import { request } from './request.js'

const UPLOAD_POLL_INTERVAL_MS = 800
const UPLOAD_TIMEOUT_MS = 120_000

interface UploadJob {
  jobId: string
  status: 'processing' | 'done' | 'error'
  message: string
  doc?: RagDocMeta
}

export function listRagDocs(): Promise<RagDocMeta[]> {
  return request('/api/rag/documents', { label: '知识库列表' })
}

export async function uploadRagFiles(files: File[]): Promise<number> {
  let added = 0
  for (const file of files) {
    const form = new FormData()
    form.append('file', file)
    let job = await request<UploadJob>('/api/rag/upload', {
      method: 'POST',
      data: form,
      label: '上传知识库文档'
    })
    const deadline = Date.now() + UPLOAD_TIMEOUT_MS
    while (job.status === 'processing') {
      await new Promise((resolve) => setTimeout(resolve, UPLOAD_POLL_INTERVAL_MS))
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`文档 ${file.name} 入库超时，请稍后重试`)
      job = await request<UploadJob>(`/api/rag/upload/${encodeURIComponent(job.jobId)}`, {
        timeout: Math.min(remaining, 30_000),
        label: '查询入库进度'
      })
    }
    if (job.status === 'error') throw new Error(job.message || `文档 ${file.name} 入库失败`)
    if (job.doc) added += 1
  }
  return added
}

export async function removeRagDoc(id: string): Promise<RagDocMeta[]> {
  await request(`/api/rag/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    label: '删除知识库文档'
  })
  return listRagDocs()
}

export async function clearRagDocs(): Promise<RagDocMeta[]> {
  await request('/api/rag/clear', { method: 'POST', label: '清空知识库' })
  return listRagDocs()
}
