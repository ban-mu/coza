import { findProviderInfo } from '../providers'
import { getApiKey } from '../secrets'
import { getSettings } from '../store'

/** 千问 DashScope 兼容模式单次最多 10 条 input */
const BATCH_SIZE = 10

/**
 * 用千问（DashScope OpenAI 兼容接口）生成向量。
 * 只依赖「千问」这把 Key：DeepSeek 没有公开 Embedding 接口。
 */
export async function embedTexts(texts: string[], model: string): Promise<number[][]> {
  const apiKey = getApiKey('qwen')
  if (!apiKey) {
    throw new Error('未配置「千问 Qwen」的 API Key，无法生成向量。请先在 设置 → 供应商与密钥 中填写。')
  }
  const info = findProviderInfo(getSettings(), 'qwen')
  const base = (info?.baseURL || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '')
  const url = `${base}/embeddings`

  const vectors: number[][] = []
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE)
    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({ model, input: batch, encoding_format: 'float' })
      })
    } catch (error) {
      throw new Error(`向量接口请求失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300)
      throw new Error(`向量生成失败：HTTP ${res.status} ${body}`)
    }
    const json = (await res.json()) as { data?: Array<{ embedding?: number[] }> }
    const batchVectors = (json.data ?? []).map((item) => item.embedding ?? [])
    if (batchVectors.length !== batch.length || batchVectors.some((vector) => !vector.length)) {
      throw new Error('向量接口返回格式异常，请检查「向量模型」是否为 DashScope 兼容的 Embedding 模型')
    }
    vectors.push(...batchVectors)
  }
  return vectors
}
