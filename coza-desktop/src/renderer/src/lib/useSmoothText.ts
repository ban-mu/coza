import { useEffect, useRef, useState } from 'react'

/** 两帧之间最少间隔：约 40fps，既能看出逐字效果，又不至于每帧都重排 Markdown */
const FRAME_INTERVAL = 24
/** 单帧最多吐出的字符数，避免大段补发时闪成一大块 */
const MAX_STEP = 120

/**
 * 把「网络到达速度」和「视觉输出速度」解耦。
 *
 * 模型返回的 delta 是突发的：可能 300ms 一个字没有，然后一次来 800 字。
 * 直接渲染会出现「卡住 → 瞬移」。这里维护一个显示游标，用 rAF 按帧推进：
 * - 积压越多，每帧推进得越快（追赶），但不会超过服务端已到达的内容；
 * - 流结束后立即对齐全文，避免尾巴拖太久。
 */
export function useSmoothText(text: string, active: boolean, resetKey?: string): string {
  const [shown, setShown] = useState(active ? '' : text)
  const shownRef = useRef(active ? '' : text)
  const targetRef = useRef(text)
  const activeRef = useRef(active)
  const posRef = useRef(active ? 0 : text.length)
  const rafRef = useRef<number | null>(null)
  const lastRef = useRef(0)

  useEffect(() => {
    posRef.current = 0
    shownRef.current = ''
    setShown('')
  }, [resetKey])

  useEffect(() => {
    activeRef.current = active
    targetRef.current = text

    if (!active) {
      posRef.current = text.length
      shownRef.current = text
      setShown(text)
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      return
    }

    // 文本被整体替换（重试、切换会话）而不是追加时，从头播放
    if (!text.startsWith(shownRef.current)) {
      posRef.current = 0
      shownRef.current = ''
      setShown('')
    }

    if (rafRef.current !== null) return

    const tick = (now: number): void => {
      rafRef.current = null
      if (!activeRef.current) return
      if (now - lastRef.current < FRAME_INTERVAL) {
        rafRef.current = requestAnimationFrame(tick)
        return
      }
      lastRef.current = now
      const target = targetRef.current
      const backlog = target.length - posRef.current
      if (backlog <= 0) return
      const step = Math.min(backlog, MAX_STEP, Math.max(1, Math.ceil(backlog * 0.18)))
      posRef.current += step
      const next = target.slice(0, posRef.current)
      shownRef.current = next
      setShown(next)
      if (posRef.current < target.length) {
        rafRef.current = requestAnimationFrame(tick)
      }
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [text, active, resetKey])

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [])

  return shown
}
