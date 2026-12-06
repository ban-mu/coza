import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import type { RagDocMeta } from '@shared/types'
import { getSettings } from '../store'
import { embedTexts } from './embed'
import { addDocument, chunkText, hasVectors, search } from './store'

const MAX_FILE_BYTES = 1024 * 1024
const MAX_TEXT_CHARS = 200_000

/**
 * 导入本地文本类文档：读取 → 切分 → Embedding → 写入本地向量库。
 * 目前只处理纯文本（.md/.txt/.json/.log/.csv 及常见源码），PDF/Word 解析留给后续里程碑。
 */
export async function importDocuments(paths: string[]): Promise<RagDocMeta[]> {
  const settings = getSettings()
  const added: RagDocMeta[] = []
  for (const file of paths) {
    let raw: string
    try {
      const stat = statSync(file)
      if (!stat.isFile()) continue
      if (stat.size > MAX_FILE_BYTES) continue
      raw = readFileSync(file, 'utf-8')
    } catch {
      continue
    }
    if (!raw.trim()) continue
    const text = raw.slice(0, MAX_TEXT_CHARS)
    const chunks = chunkText(text)
    if (!chunks.length) continue
    const vectors = await embedTexts(chunks, settings.embeddingModel)
    added.push(addDocument({ name: basename(file), source: file, text, vectors }))
  }
  if (!added.length) throw new Error('没有可导入的文本内容（仅支持 ≤1MB 的纯文本文档）')
  return added
}

/** 检索并拼装成 System Prompt 中的参考资料块 */
export async function retrieveContext(query: string): Promise<string> {
  const settings = getSettings()
  if (!settings.ragEnabled || !query.trim() || !hasVectors()) return ''
  const [vector] = await embedTexts([query], settings.embeddingModel)
  const hits = search(vector, settings.ragTopK)
  if (!hits.length) return ''
  return hits
    .map(
      (hit, index) =>
        `【${index + 1}】来源：${hit.doc}（相似度 ${(hit.score * 100).toFixed(1)}%）\n${hit.text}`
    )
    .join('\n\n')
}
