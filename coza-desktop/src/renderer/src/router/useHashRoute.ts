import { useCallback, useEffect, useState } from 'react'

/**
 * 极简 hash 路由。
 *
 * 用 hash（#/xxx）而不是 history API，是为了兼容 Electron 打包后的 file:// 加载：
 * file:// 下没有服务端做路由 fallback，history 路由刷新会丢页；hash 路由始终落在
 * 同一个 index.html，由前端接管切换，dev（http://localhost）与 prod（file://）都能跑。
 */
function currentPath(): string {
  const hash = window.location.hash.replace(/^#/, '')
  return hash || '/'
}

export function useHashRoute(): { path: string; navigate: (to: string) => void } {
  const [path, setPath] = useState(currentPath)

  useEffect(() => {
    const onChange = (): void => setPath(currentPath())
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  const navigate = useCallback((to: string): void => {
    const normalized = to.startsWith('/') ? to : `/${to}`
    if (currentPath() === normalized) return
    window.location.hash = normalized
  }, [])

  return { path, navigate }
}
