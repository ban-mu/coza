import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { NetLogEntry } from '@shared/types'

/**
 * 开发调试抽屉：展示主进程采集的网络请求。
 *
 * 主进程的 fetch 不经过渲染进程网络栈，DevTools 的 Network 面板看不到，
 * 这里用主进程推送的记录模拟一个精简版 Network：入参、状态码、首字节/总耗时、SSE 帧数、响应预览。
 *
 * 仅在开发模式（渲染层由 dev server 以 http:// 提供）挂载；生产构建走 file://，不会渲染。
 */
export function DebugPanel() {
  const [open, setOpen] = useState(false)
  const [entries, setEntries] = useState<NetLogEntry[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    let alive = true
    void window.coast.netlog.list().then((items) => {
      if (alive) setEntries(items)
    })
    const off = window.coast.netlog.onEntry((entry) => {
      setEntries((prev) => {
        const index = prev.findIndex((item) => item.id === entry.id)
        if (index === -1) {
          const next = [...prev, entry]
          return next.length > 100 ? next.slice(next.length - 100) : next
        }
        const next = prev.slice()
        next[index] = entry
        return next
      })
    })
    return () => {
      alive = false
      off()
    }
  }, [open])

  const active = useMemo(
    () => entries.find((entry) => entry.id === activeId) ?? entries[entries.length - 1],
    [entries, activeId]
  )

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        style={{
          position: 'fixed',
          right: 16,
          bottom: 16,
          zIndex: 1200,
          padding: '6px 12px',
          borderRadius: 14,
          border: '1px solid #e2ddd6',
          background: '#fffdf9',
          color: '#8a8178',
          fontSize: 12,
          cursor: 'pointer',
          boxShadow: '0 2px 8px rgba(0,0,0,0.08)'
        }}
        title="主进程网络请求（仅开发模式）"
      >
        调试 {entries.length ? `· ${entries.length}` : ''}
      </button>

      {open && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            right: 0,
            bottom: 0,
            width: 760,
            maxWidth: '92vw',
            zIndex: 1300,
            display: 'flex',
            flexDirection: 'column',
            background: '#fbfaf8',
            borderLeft: '1px solid #e6e1d9',
            boxShadow: '-6px 0 24px rgba(0,0,0,0.08)',
            fontSize: 12,
            color: '#3f3a34'
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '10px 12px',
              borderBottom: '1px solid #e6e1d9'
            }}
          >
            <strong style={{ fontSize: 13 }}>主进程网络请求</strong>
            <span style={{ color: '#a09a91' }}>入参 / 出参 / 耗时（仅开发模式）</span>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button
                type="button"
                onClick={() => {
                  void window.coast.netlog.clear()
                  setEntries([])
                  setActiveId(null)
                }}
                style={buttonStyle}
              >
                清空
              </button>
              <button type="button" onClick={() => setOpen(false)} style={buttonStyle}>
                关闭
              </button>
            </div>
          </div>

          <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
            <div style={{ width: 300, overflow: 'auto', borderRight: '1px solid #e6e1d9' }}>
              {entries.length === 0 && (
                <div style={{ padding: 12, color: '#a09a91' }}>还没有请求，发一条消息试试。</div>
              )}
              {entries
                .slice()
                .reverse()
                .map((entry) => {
                  const selected = active?.id === entry.id
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => setActiveId(entry.id)}
                      style={{
                        display: 'block',
                        width: '100%',
                        textAlign: 'left',
                        padding: '8px 10px',
                        border: 'none',
                        borderBottom: '1px solid #f0ece5',
                        background: selected ? '#f2ede4' : 'transparent',
                        cursor: 'pointer',
                        color: 'inherit',
                        font: 'inherit'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={methodStyle}>{entry.method}</span>
                        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {entry.label}
                        </span>
                        <StatusChip entry={entry} />
                      </div>
                      <div style={{ color: '#a09a91', marginTop: 2 }}>
                        {formatTime(entry.startedAt)}
                        {entry.totalMs !== undefined ? ` · ${entry.totalMs}ms` : entry.pending ? ' · 进行中' : ''}
                      </div>
                    </button>
                  )
                })}
            </div>

            <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
              {!active ? (
                <div style={{ color: '#a09a91' }}>选择左侧请求查看详情</div>
              ) : (
                <>
                  <Field label="请求">
                    <span style={{ wordBreak: 'break-all' }}>
                      {active.method} {active.url}
                    </span>
                  </Field>
                  <Field label="时间">
                    {formatTime(active.startedAt)}
                    {active.headersMs !== undefined && ` · 响应头 ${active.headersMs}ms`}
                    {active.firstByteMs !== undefined && ` · 首字节 ${active.firstByteMs}ms`}
                    {active.totalMs !== undefined && ` · 总耗时 ${active.totalMs}ms`}
                  </Field>
                  <Field label="结果">
                    <StatusChip entry={active} />
                    {active.chunks !== undefined && (
                      <span style={{ marginLeft: 8, color: '#8a8178' }}>
                        SSE {active.chunks} 帧 / {active.bytes ?? 0} 字节
                      </span>
                    )}
                  </Field>
                  {active.error && (
                    <Field label="错误">
                      <span style={{ color: '#c0392b' }}>{active.error}</span>
                    </Field>
                  )}
                  {active.requestBody && (
                    <Field label="入参">
                      <pre style={preStyle}>{pretty(active.requestBody)}</pre>
                    </Field>
                  )}
                  {active.responsePreview && (
                    <Field label="出参预览">
                      <pre style={preStyle}>{active.responsePreview}</pre>
                    </Field>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

const buttonStyle = {
  padding: '3px 10px',
  border: '1px solid #ddd7ce',
  borderRadius: 6,
  background: '#fff',
  cursor: 'pointer',
  fontSize: 12,
  color: '#5c554d'
}

const methodStyle = {
  fontSize: 10,
  fontWeight: 600,
  color: '#7a6f63',
  background: '#f1ece3',
  borderRadius: 3,
  padding: '1px 4px'
}

const preStyle = {
  margin: 0,
  padding: 8,
  background: '#f5f2ed',
  borderRadius: 6,
  whiteSpace: 'pre-wrap' as const,
  wordBreak: 'break-all' as const,
  maxHeight: 260,
  overflow: 'auto',
  fontSize: 11,
  lineHeight: 1.5
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ color: '#a09a91', marginBottom: 3 }}>{label}</div>
      <div>{children}</div>
    </div>
  )
}

function StatusChip({ entry }: { entry: NetLogEntry }) {
  let text = entry.pending ? '进行中' : '—'
  let color = '#8a8178'
  let background = '#efece7'
  if (entry.error) {
    text = '失败'
    color = '#c0392b'
    background = '#fbeceb'
  } else if (entry.status !== undefined) {
    text = String(entry.status)
    if (entry.ok) {
      color = '#1e7d4f'
      background = '#e9f6ef'
    } else {
      color = '#c0392b'
      background = '#fbeceb'
    }
  }
  return (
    <span
      style={{
        fontSize: 10,
        color,
        background,
        borderRadius: 3,
        padding: '1px 5px',
        fontWeight: 600
      }}
    >
      {text}
    </span>
  )
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}
