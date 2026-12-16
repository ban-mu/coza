/**
 * 极简 unified diff 生成器。
 *
 * 用途：模型调用写工具时，把「改前 / 改后」渲染成红绿对照给用户确认。
 * 刻意不引第三方 diff 库：
 *   - replace_in_file 的改动是局部的，先裁掉公共前后缀再算差异就足够；
 *   - 中间块过大时退化成「整段删除 + 整段新增」，避免 DP 在超大文件上爆内存。
 */

/** diff 上下文行数，和 git 默认值保持一致 */
const CONTEXT = 3

/** 中间块超过这个规模就不再算 LCS，直接整段替换 */
const LCS_LIMIT = 200_000

export interface UnifiedDiff {
  /** 可直接渲染的 diff 文本 */
  text: string
  additions: number
  deletions: number
}

type Op = { type: 'equal' | 'del' | 'add'; line: string }

function splitLines(text: string): string[] {
  if (!text) return []
  return text.split(/\r?\n/)
}

/** 逐行 LCS，返回差异操作序列；规模过大时退化为全删全增 */
function diffMiddle(before: string[], after: string[]): Op[] {
  if (before.length * after.length > LCS_LIMIT) {
    return [
      ...before.map((line) => ({ type: 'del' as const, line })),
      ...after.map((line) => ({ type: 'add' as const, line }))
    ]
  }

  const rows = before.length + 1
  const cols = after.length + 1
  const table = new Uint32Array(rows * cols)
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i * cols + j] =
        before[i] === after[j]
          ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1])
    }
  }

  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      ops.push({ type: 'equal', line: before[i] })
      i += 1
      j += 1
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      ops.push({ type: 'del', line: before[i] })
      i += 1
    } else {
      ops.push({ type: 'add', line: after[j] })
      j += 1
    }
  }
  while (i < before.length) {
    ops.push({ type: 'del', line: before[i] })
    i += 1
  }
  while (j < after.length) {
    ops.push({ type: 'add', line: after[j] })
    j += 1
  }
  return ops
}

/**
 * 生成单 hunk 的 unified diff。
 * @param relPath 相对工作区路径，用于 a/ b/ 前缀
 * @param before  改前内容，新建文件传空串
 * @param after   改后内容
 */
export function buildUnifiedDiff(relPath: string, before: string, after: string): UnifiedDiff {
  const oldLines = splitLines(before)
  const newLines = splitLines(after)

  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const middle = diffMiddle(
    oldLines.slice(prefix, oldLines.length - suffix),
    newLines.slice(prefix, newLines.length - suffix)
  )

  const contextBefore = Math.min(CONTEXT, prefix)
  const contextAfter = Math.min(CONTEXT, suffix)
  const head = oldLines.slice(prefix - contextBefore, prefix)
  const tail = oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + contextAfter)

  const additions = middle.filter((op) => op.type === 'add').length
  const deletions = middle.filter((op) => op.type === 'del').length

  const oldCount = contextBefore + deletions + contextAfter
  const newCount = contextBefore + additions + contextAfter
  const oldStart = oldCount === 0 ? 0 : prefix - contextBefore + 1
  const newStart = newCount === 0 ? 0 : prefix - contextBefore + 1

  const body: string[] = []
  for (const line of head) body.push(' ' + line)
  for (const op of middle) body.push((op.type === 'add' ? '+' : '-') + op.line)
  for (const line of tail) body.push(' ' + line)

  const text = [
    before ? `--- a/${relPath}` : '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...body
  ].join('\n')

  return { text, additions, deletions }
}
