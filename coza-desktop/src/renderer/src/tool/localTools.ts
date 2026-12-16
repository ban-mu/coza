/**
 * 本地工具执行器。
 *
 * 服务端只在系统提示里「声明」这些工具（见 coza-server agent_runtime.CLIENT_TOOLS），
 * 真正读取用户磁盘的动作全部发生在桌面端主进程，
 * 渲染层只负责把服务端下发的 tool_request 翻译成 window.coast 调用。
 */

import type { WorkspaceWritePreview, WorkspaceWriteRequest } from '@shared/types'

/** 工具名与服务端声明保持一致，改名要两边同步 */
export type LocalToolName =
  | 'list_workspace_dir'
  | 'read_workspace_file'
  | 'search_workspace'
  | 'run_shell_command'
  | 'replace_in_file'
  | 'write_workspace_file'

/**
 * 需要人工审批的工具，与服务端 APPROVAL_REQUIRED_TOOLS 对齐。
 * 真正是否弹窗以服务端下发的事件为准，这里只作为兜底判断。
 */
export const APPROVAL_REQUIRED_TOOLS = new Set<string>([
  'read_workspace_file',
  'run_shell_command',
  'replace_in_file',
  'write_workspace_file'
])

/** 会改动用户磁盘的工具：审批时必须展示 diff */
export const WRITE_TOOLS = new Set<string>(['replace_in_file', 'write_workspace_file'])

/** 单次工具回传的最大字符数，和服务端 MAX_TOOL_RESULT_CHARS 对齐 */
const MAX_RESULT_CHARS = 16_000

function pickString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  return typeof value === 'string' ? value : ''
}

function pickNumber(args: Record<string, unknown>, key: string, fallback: number): number {
  const value = Number(args[key])
  return Number.isFinite(value) ? value : fallback
}

/** 把模型的工具参数翻译成主进程的写盘请求，非写工具返回 null */
export function toWriteRequest(
  name: string,
  args: Record<string, unknown>
): WorkspaceWriteRequest | null {
  const path = pickString(args, 'path')
  if (!path) throw new Error('path 不能为空')
  if (name === 'replace_in_file') {
    const oldString = pickString(args, 'old_string')
    if (!oldString) throw new Error('old_string 不能为空')
    return { path, mode: 'replace', oldString, newString: pickString(args, 'new_string') }
  }
  if (name === 'write_workspace_file') {
    return { path, mode: 'create', newString: pickString(args, 'content') }
  }
  return null
}

/** 写操作回传给模型的文本：带上 diff，模型据此自检改得对不对 */
function describeWrite(preview: WorkspaceWritePreview): string {
  const action = preview.created ? '已新建' : '已修改'
  return `${action} ${preview.path}（+${preview.additions} -${preview.deletions}）\n${preview.diff}`.slice(
    0,
    MAX_RESULT_CHARS
  )
}

/**
 * 执行一个本地工具，返回给模型的纯文本结果。
 * 抛出的错误会被调用方捕获并作为 error 回传，不中断整轮对话。
 */
export async function runLocalTool(name: string, args: Record<string, unknown>): Promise<string> {
  switch (name as LocalToolName) {
    case 'list_workspace_dir': {
      const text = await window.coast.workspace.list(
        pickString(args, 'path'),
        pickNumber(args, 'depth', 2)
      )
      return text.slice(0, MAX_RESULT_CHARS)
    }
    case 'read_workspace_file': {
      const path = pickString(args, 'path')
      if (!path) throw new Error('path 不能为空')
      const file = await window.coast.workspace.readFile(path, {
        startLine: pickNumber(args, 'start_line', 1),
        endLine: pickNumber(args, 'end_line', 400)
      })
      const hint = file.truncated ? '\n…（内容已截断）' : ''
      return `# ${file.path}（${file.size} 字节，语言 ${file.language}）\n${file.content}${hint}`.slice(
        0,
        MAX_RESULT_CHARS
      )
    }
    case 'search_workspace': {
      const query = pickString(args, 'query')
      if (!query.trim()) throw new Error('query 不能为空')
      const text = await window.coast.workspace.search(
        query,
        pickString(args, 'path'),
        pickNumber(args, 'max_results', 20)
      )
      return text.slice(0, MAX_RESULT_CHARS)
    }
    case 'run_shell_command': {
      const command = pickString(args, 'command')
      if (!command.trim()) throw new Error('command 不能为空')
      const text = await window.coast.workspace.shell(command, pickString(args, 'cwd'))
      return text.slice(0, MAX_RESULT_CHARS)
    }
    case 'replace_in_file':
    case 'write_workspace_file': {
      const request = toWriteRequest(name, args)
      if (!request) throw new Error(`不支持的工具：${name}`)
      return describeWrite(await window.coast.workspace.applyWrite(request))
    }
    default:
      throw new Error(`不支持的工具：${name}`)
  }
}
