/**
 * 轻量本地向量库
 *
 * 不引入原生模块（better-sqlite3 / Chroma），直接用 JSON 落盘：
 *   userData/data/rag/index.json
 *
 * 索引结构：
 *   { docs: [{ id, name, source, addedAt, chars, chunks: [{ text, vector }] }] }
 *
 * 规模控制：最多 50 个文档、单文档最多 400 块、每块 500 字符（重叠 50）。
 * 这个量级下 JSON 读写与内存余弦检索都足够快，也便于面试演示时查看。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RagDocMeta } from '@shared/types'
import { dataDir } from '../store'

export const CHUNK_SIZE = 500
export const CHUNK_OVERLAP = 50
const MAX_DOCS = 50
const MAX_CHUNKS_PER_DOC = 400

interface RagChunk {
  text: string
  vector: number[]
}

interface RagDoc {
  id: string
  name: string
  source: string
  addedAt: number
  chars: number
  chunks: RagChunk[]
}

interface RagIndex {
  docs: RagDoc[]
}

export interface RagHit {
  doc: string
  source: string
  text: string
  score: number
}

function indexPath(): string {
  return join(dataDir(), 'rag', 'index.json')
}

export function readIndex(): RagIndex {
  const file = indexPath()
  if (!existsSync(file)) return { docs: [] }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as RagIndex
    return { docs: Array.isArray(parsed.docs) ? parsed.docs : [] }
  } catch {
    return { docs: [] }
  }
}

function writeIndex(index: RagIndex): void {
  const file = indexPath()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(index), 'utf-8')
  renameSync(tmp, file)
}

function toMeta(doc: RagDoc): RagDocMeta {
  return {
    id: doc.id,
    name: doc.name,
    source: doc.source,
    chunks: doc.chunks.length,
    chars: doc.chars,
    addedAt: doc.addedAt
  }
}

export function listDocs(): RagDocMeta[] {
  return readIndex().docs.map(toMeta)
}

/** 固定长度 + 重叠滑窗切分，先压缩连续空白以降低无效块 */
export function chunkText(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim()
  if (!normalized) return []
  const chunks: string[] = []
  const step = CHUNK_SIZE - CHUNK_OVERLAP
  for (let start = 0; start < normalized.length; start += step) {
    const piece = normalized.slice(start, start + CHUNK_SIZE).trim()
    if (piece.length >= 20) chunks.push(piece)
    if (start + CHUNK_SIZE >= normalized.length) break
    if (chunks.length >= MAX_CHUNKS_PER_DOC) break
  }
  return chunks
}

export function addDocument(input: {
  name: string
  source: string
  text: string
  vectors: number[][]
}): RagDocMeta {
  const index = readIndex()
  const chunks: RagChunk[] = []
  const texts = chunkText(input.text)
  const count = Math.min(texts.length, input.vectors.length)
  for (let i = 0; i < count; i += 1) {
    chunks.push({ text: texts[i], vector: input.vectors[i] })
  }
  // 同名同来源重复导入时先替换
  index.docs = index.docs.filter((doc) => doc.source !== input.source)
  const doc: RagDoc = {
    id: randomUUID(),
    name: input.name,
    source: input.source,
    addedAt: Date.now(),
    chars: input.text.length,
    chunks
  }
  index.docs.unshift(doc)
  index.docs = index.docs.slice(0, MAX_DOCS)
  writeIndex(index)
  return toMeta(doc)
}

export function removeDoc(id: string): RagDocMeta[] {
  const index = readIndex()
  index.docs = index.docs.filter((doc) => doc.id !== id)
  writeIndex(index)
  return index.docs.map(toMeta)
}

export function clearDocs(): RagDocMeta[] {
  writeIndex({ docs: [] })
  return []
}

export function hasVectors(): boolean {
  return readIndex().docs.some((doc) => doc.chunks.length > 0)
}

export function cosine(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/** 余弦相似度召回 Top-K，返回带来源与分值的片段 */
export function search(queryVector: number[], topK: number): RagHit[] {
  const hits: RagHit[] = []
  for (const doc of readIndex().docs) {
    for (const chunk of doc.chunks) {
      hits.push({
        doc: doc.name,
        source: doc.source,
        text: chunk.text,
        score: cosine(queryVector, chunk.vector)
      })
    }
  }
  return hits
    .filter((hit) => hit.score > 0.15)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(topK, 10)))
}
