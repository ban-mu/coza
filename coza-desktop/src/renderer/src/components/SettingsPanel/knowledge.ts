import type { RagDocMeta } from '@shared/types'
import { api } from '@/api/api.js'
import { del, get, post } from '@/api/request.js'

const UPLOAD_POLL_INTERVAL_MS = 800
const UPLOAD_TIMEOUT_MS = 120_000

interface UploadJob {
  jobId: string
  status: 'processing' | 'done' | 'error'
  message: string
  doc?: RagDocMeta
}

export function listRagDocs(): Promise<RagDocMeta[]> {
  return get(api.rag.documents)
}

export async function uploadRagFiles(files: File[]): Promise<number> {
  let added = 0
  for (const file of files) {
    const form = new FormData()
    form.append('file', file)
    let job = await post<UploadJob>(api.rag.upload, form)
    const deadline = Date.now() + UPLOAD_TIMEOUT_MS
    while (job.status === 'processing') {
      await new Promise((resolve) => setTimeout(resolve, UPLOAD_POLL_INTERVAL_MS))
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`文档 ${file.name} 入库超时，请稍后重试`)
      job = await get<UploadJob>(api.rag.uploadStatus(job.jobId), {
        timeout: Math.min(remaining, 30_000)
      })
    }
    if (job.status === 'error') throw new Error(job.message || `文档 ${file.name} 入库失败`)
    if (job.doc) added += 1
  }
  return added
}

export async function removeRagDoc(id: string): Promise<RagDocMeta[]> {
  await del(api.rag.document(id))
  return listRagDocs()
}

export async function clearRagDocs(): Promise<RagDocMeta[]> {
  await post(api.rag.clear)
  return listRagDocs()
}
