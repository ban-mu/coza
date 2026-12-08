/**
 * 流式 Markdown 解析。
 *
 * 大模型输出是逐段到达的：一次 delta 可能只有半个单词、半个代码围栏，
 * 也可能是闭合的整段。这里把文本切成「块」，块 key 由起始行号决定，
 * 因此同一条回复在持续增长时，已经完成的块 key 与文本都不变，
 * 配合 React.memo 可以只重渲染正在增长的最后一块。
 *
 * 不追求完整 CommonMark，只覆盖模型最常输出的结构：
 * 标题、段落、围栏代码、无序/有序列表、引用、分隔线。
 */

export type MarkdownBlock =
  | { key: string; kind: 'heading'; level: number; text: string }
  | { key: string; kind: 'paragraph'; text: string; complete: boolean }
  | { key: string; kind: 'code'; language: string; text: string; complete: boolean }
  | { key: string; kind: 'list'; ordered: boolean; items: string[]; complete: boolean }
  | { key: string; kind: 'quote'; text: string; complete: boolean }
  | { key: string; kind: 'rule' }

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*([^ \t]*)[^\r\n]*$/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const UNORDERED = /^ {0,4}[-*+][ \t]+(.*)$/
const ORDERED = /^ {0,4}\d{1,9}[.)][ \t]+(.*)$/
const QUOTE = /^ {0,3}>[ \t]?(.*)$/

type Pending =
  | { kind: 'paragraph'; lines: string[]; start: number }
  | { kind: 'list'; ordered: boolean; items: string[]; start: number }
  | { kind: 'quote'; lines: string[]; start: number }

export function parseMarkdownBlocks(text: string, streaming: boolean): MarkdownBlock[] {
  if (!text) return []
  const lines = text.split(/\r?\n/)
  const blocks: MarkdownBlock[] = []
  let pending: Pending | null = null
  let code: { delimiter: string; language: string; lines: string[]; start: number } | null = null

  const flush = (complete: boolean): void => {
    if (!pending) return
    const key = `${pending.kind}-${pending.start}`
    if (pending.kind === 'paragraph') {
      const body = pending.lines.join('\n').replace(/\s+$/, '')
      if (body) blocks.push({ key, kind: 'paragraph', text: body, complete })
    } else if (pending.kind === 'list') {
      if (pending.items.length) {
        blocks.push({
          key,
          kind: 'list',
          ordered: pending.ordered,
          items: pending.items,
          complete
        })
      }
    } else {
      const body = pending.lines.join('\n').replace(/\s+$/, '')
      if (body) blocks.push({ key, kind: 'quote', text: body, complete })
    }
    pending = null
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    // 流式模式下最后一行可能还没收完（例如围栏只到了两个反引号），先按普通文本处理
    const completeLine = index < lines.length - 1 || !streaming

    if (code) {
      const candidate = line.trim()
      const looksLikeFence =
        /^ {0,3}(?:`+|~+)[ \t]*$/.test(line) && candidate[0] === code.delimiter[0]
      if (completeLine && looksLikeFence && candidate.length >= code.delimiter.length) {
        blocks.push({
          key: `code-${code.start}`,
          kind: 'code',
          language: code.language,
          text: code.lines.join('\n'),
          complete: true
        })
        code = null
      } else if (completeLine || !looksLikeFence) {
        code.lines.push(line)
      }
      continue
    }

    const opening = completeLine ? FENCE.exec(line) : null
    if (opening) {
      flush(true)
      code = { delimiter: opening[1], language: opening[2].slice(0, 32), lines: [], start: index }
      continue
    }

    if (!line.trim()) {
      if (completeLine) flush(true)
      continue
    }

    const heading = completeLine ? HEADING.exec(line) : null
    if (heading) {
      flush(true)
      blocks.push({
        key: `heading-${index}`,
        kind: 'heading',
        level: heading[1].length,
        text: heading[2].trim()
      })
      continue
    }

    if (completeLine && RULE.test(line)) {
      flush(true)
      blocks.push({ key: `rule-${index}`, kind: 'rule' })
      continue
    }

    const quote = completeLine ? QUOTE.exec(line) : null
    if (quote) {
      if (pending?.kind !== 'quote') {
        flush(true)
        pending = { kind: 'quote', lines: [], start: index }
      }
      pending.lines.push(quote[1])
      continue
    }

    const unordered = completeLine ? UNORDERED.exec(line) : null
    const ordered = unordered ? null : completeLine ? ORDERED.exec(line) : null
    if (unordered || ordered) {
      const isOrdered = Boolean(ordered)
      const item = (ordered ?? unordered)![1]
      if (pending?.kind !== 'list' || pending.ordered !== isOrdered) {
        flush(true)
        pending = { kind: 'list', ordered: isOrdered, items: [], start: index }
      }
      pending.items.push(item)
      continue
    }

    if (pending?.kind === 'paragraph') {
      pending.lines.push(line)
    } else {
      flush(true)
      pending = { kind: 'paragraph', lines: [line], start: index }
    }
  }

  flush(!streaming)
  if (code) {
    blocks.push({
      key: `code-${code.start}`,
      kind: 'code',
      language: code.language,
      text: code.lines.join('\n'),
      complete: !streaming
    })
  }
  return blocks
}
