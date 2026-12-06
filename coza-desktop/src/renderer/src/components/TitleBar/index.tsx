import { Icon } from '../Icon'
import { useAppStore } from '../../store/appStore'
import styles from './index.module.less'

interface TitleBarProps {
  simplified?: boolean
}

export function TitleBar({ simplified = false }: TitleBarProps) {
  const newSession = useAppStore((state) => state.newSession)

  return (
    <header className={styles.bar}>
      <div className={styles.left}>
        {!simplified && (
          <>
            <button className={styles.iconBtn} title="新会话" onClick={() => void newSession()}>
              <Icon name="panel" size={17} />
            </button>
            <button className={styles.iconBtn} title="重新加载" onClick={() => location.reload()}>
              <Icon name="reload" />
            </button>
          </>
        )}
      </div>

      {!simplified && <div className={styles.title}>Coast Desktop</div>}

      <div className={styles.right}>
        <button
          className={styles.winBtn}
          title="最小化"
          onClick={() => void window.coast.window.minimize()}
        >
          <Icon name="minus" />
        </button>
        <button
          className={styles.winBtn}
          title="最大化"
          onClick={() => void window.coast.window.toggleMaximize()}
        >
          <Icon name="square" size={13} />
        </button>
        <button
          className={`${styles.winBtn} ${styles.close}`}
          title="关闭"
          onClick={() => void window.coast.window.close()}
        >
          <Icon name="close" />
        </button>
      </div>
    </header>
  )
}
