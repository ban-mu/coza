/**
 * 企业知识库客户端
 *
 * 切分、向量化、向量存储与 Top-K 召回全部在 coza-server 完成；
 * 桌面端只负责选择文件、上传、轮询入库进度和展示服务端返回的文档列表。
 * 网关负责校验登录 JWT，并用内部令牌把请求转发给 coza-server。
 */
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { RagDocMeta } from '@shared/types'
import { getGatewayToken } from './secrets'

const GATEWAY_ORIGIN = 'http://127.0.0.1:8787'
const UPLOAD_POLL_INTERVAL_MS = 800
const UPLOAD_TIMEOUT_MS = 120_000

interface UploadJob {
  jobId: string
  status: 'processing' | 'done' | 'error'
  progress: number
  message: string
  doc?: RagDocMeta
}

async function gatewayFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = getGatewayToken()
  if (!token) throw new Error('登录已失效，请重新登录')
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  const res = await fetch(`${GATEWAY_ORIGIN}${path}`, { ...init, headers })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { detail?: string; error?: { message?: string } }
      detail = body.detail || body.error?.message || detail
    } catch {
      // 响应不是 JSON 时保留状态码
    }
    throw new Error(detail)
  }
  return res
}

/** 服务端知识库文档列表 */
export async function listRagDocs(): Promise<RagDocMeta[]> {
  const res = await gatewayFetch('/api/rag/documents')
  return (await res.json()) as RagDocMeta[]
}

/** 上传单个文档并等待服务端完成切片与向量化 */
async function uploadOne(path: string): Promise<UploadJob> {
  const bytes = await readFile(path)
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(bytes)]), basename(path))
  const res = await gatewayFetch('/api/rag/upload', { method: 'POST', body: form })
  let job = (await res.json()) as UploadJob
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS

  while (job.status === 'processing') {
    if (Date.now() > deadline) {
      throw new Error(`文档 ${basename(path)} 入库超时，请稍后重试`)
    }
    await new Promise((resolve) => setTimeout(resolve, UPLOAD_POLL_INTERVAL_MS))
    const statusRes = await gatewayFetch(`/api/rag/upload/${encodeURIComponent(job.jobId)}`)
    job = (await statusRes.json()) as UploadJob
  }
  if (job.status === 'error') {
    throw new Error(job.message || `文档 ${basename(path)} 入库失败`)
  }
  return job
}

/** 批量上传，返回本次新增文档与最新列表 */
export async function uploadRagFiles(
  paths: string[]
): Promise<{ added: RagDocMeta[]; docs: RagDocMeta[] }> {
  const added: RagDocMeta[] = []
  for (const path of paths) {
    const job = await uploadOne(path)
    if (job.doc) added.push(job.doc)
  }
  return { added, docs: await listRagDocs() }
}

export async function removeRagDoc(id: string): Promise<RagDocMeta[]> {
  await gatewayFetch(`/api/rag/documents/${encodeURIComponent(id)}`, { method: 'DELETE' })
  return listRagDocs()
}

export async function clearRagDocs(): Promise<RagDocMeta[]> {
  await gatewayFetch('/api/rag/clear', { method: 'POST' })
  return listRagDocs()
}
