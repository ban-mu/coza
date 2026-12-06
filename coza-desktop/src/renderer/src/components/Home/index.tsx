import { Composer } from '../Composer'
import { Icon } from '../Icon'
import { useAppStore } from '../../store/appStore'
import styles from './index.module.less'

const SUGGESTIONS = [
  {
    icon: 'folder' as const,
    title: '看看工作区结构',
    desc: '让智能体列目录并给出项目概览',
    prompt: '看看当前工作区的结构，简要说明这个项目是做什么的。'
  },
  {
    icon: 'file' as const,
    title: '写一份项目 README',
    desc: '基于真实代码生成说明文档',
    prompt: '阅读工作区里的关键文件，为这个项目写一份 README。'
  },
  {
    icon: 'bulb' as const,
    title: '排查构建报错',
    desc: '定位问题并给出修复方案',
    prompt: '我的构建失败了，帮我排查原因并给出修复步骤。'
  }
]

export function Home() {
  const send = useAppStore((state) => state.send)

  return (
    <div className={styles.home}>
      <div className={styles.inner}>
        <h1 className={styles.title}>今天想构建什么？</h1>
        <Composer variant="hero" />

        <div className={styles.tryLabel}>试试这些指令</div>
        <div className={styles.cards}>
          {SUGGESTIONS.map((item) => (
            <button key={item.title} className={styles.card} onClick={() => void send(item.prompt)}>
              <span className={styles.cardIcon}>
                <Icon name={item.icon} size={16} />
              </span>
              <span className={styles.cardTitle}>{item.title}</span>
              <span className={styles.cardDesc}>{item.desc}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
