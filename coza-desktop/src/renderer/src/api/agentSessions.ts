import type { AgentSessionDetail, AgentSessionMessage } from '@shared/types'
import { api } from './api.js'
import { del, get } from './request.js'

const PAGE_LIMIT = 200
/** 最多追 5 页，避免超长会话把历史一次性拉满 */
const MAX_PAGES = 5

/** 按 seq 游标分页读取服务端历史，离线或未登录时由调用方退回本地缓存。 */
export async function fetchAgentHistory(sessionId: string): Promise<AgentSessionMessage[]> {
  const messages: AgentSessionMessage[] = []
  let afterSeq = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const detail = await get<AgentSessionDetail>(api.agentSession.detail(sessionId), {
      params: { after_seq: afterSeq, limit: PAGE_LIMIT },
      fallback: '读取会话历史失败'
    })
    messages.push(...detail.messages)
    if (!detail.page.hasMore || !detail.messages.length) break
    afterSeq = detail.messages[detail.messages.length - 1].seq
  }
  return messages
}

/** 删除服务端会话；本地已删成功时，这里失败不影响界面。 */
export function deleteAgentSession(sessionId: string): Promise<unknown> {
  return del(api.agentSession.remove(sessionId), { fallback: '删除服务端会话失败' })
}
