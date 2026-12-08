import { Button } from 'antd'
import { TitleBar } from '@/components/TitleBar'
import { useHashRoute } from '@/router/useHashRoute'
import styles from './index.module.less'

/** 独立路由页（/finance）：验证 Electron 渲染进程的 SPA 多路由能力。 */
export function Finance() {
  const { navigate } = useHashRoute()
  return (
    <div className={styles.shell}>
      <TitleBar />
      <div className={styles.content}>
        <div className={styles.backRow}>
          <Button onClick={() => navigate('/')}>← 返回助手</Button>
        </div>

        <h2 className={styles.heading}>财务路由（Finance）</h2>
        <p>当前 hash：<code className={styles.hash}>{window.location.hash || '#/'}</code></p>
        <p>这是一个独立的 SPA 路由页面，整个切换过程没有刷新窗口、没有重新加载主进程。</p>

        <div className={styles.actions}>
          <Button type="primary" onClick={() => alert('财务按钮被点击了')}>财务按钮</Button>
          <Button onClick={() => navigate('/finance')}>原地跳转（hash 不变）</Button>
        </div>
      </div>
    </div>
  )
}
