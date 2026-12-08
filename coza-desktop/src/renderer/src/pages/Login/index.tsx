import { useRef, useState } from 'react'
import { Alert, Button, Input } from 'antd'
import { TitleBar } from '@/components/TitleBar'
import { useAppStore } from '@/store/appStore'
import { login } from './login'
import styles from './index.module.less'

/** 登录路由页（/login）：未登录时的唯一可见页面。 */
export function LoginPage() {
  const [username, setUsername] = useState('test')
  const [password, setPassword] = useState('')
  const [loginBusy, setLoginBusy] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const submitting = useRef(false)
  const authNotice = useAppStore((state) => state.authNotice)
  const loginError = submitError ?? authNotice

  const submit = async (): Promise<void> => {
    const normalizedUsername = username.trim()
    if (!normalizedUsername || !password || submitting.current) return
    submitting.current = true
    useAppStore.setState({ authNotice: null })
    setSubmitError(null)
    setLoginBusy(true)
    try {
      const authSession = await login({ username: normalizedUsername, password })
      useAppStore.setState({ authStatus: 'authenticated', authSession })
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '登录失败，请稍后重试')
    } finally {
      submitting.current = false
      setLoginBusy(false)
    }
  }

  return (
    <div className={styles.shell}>
      <TitleBar simplified />
      <main className={styles.page}>
        <section className={styles.card} aria-label="Coast 登录">
          <div className={styles.brand}>
            <span className={styles.logo}>C</span>
            <div>
              <h1 className={styles.title}>Coast Desktop</h1>
              <p className={styles.subtitle}>企业智能体工作台</p>
            </div>
          </div>

          <div className={styles.welcome}>
            <h2>登录企业账号</h2>
            <p>登录后通过 Coast 企业网关使用智能体服务</p>
          </div>

          {loginError && (
            <Alert className={styles.error} type="error" message={loginError} showIcon />
          )}

          <div className={styles.form}>
            <label className={styles.field}>
              <span>用户名</span>
              <Input
                size="large"
                value={username}
                autoComplete="username"
                placeholder="请输入用户名"
                disabled={loginBusy}
                onChange={(event) => setUsername(event.target.value)}
                onPressEnter={submit}
              />
            </label>

            <label className={styles.field}>
              <span>密码</span>
              <Input.Password
                size="large"
                value={password}
                autoComplete="current-password"
                placeholder="请输入密码"
                disabled={loginBusy}
                onChange={(event) => setPassword(event.target.value)}
                onPressEnter={submit}
              />
            </label>

            <Button
              className={styles.submit}
              type="primary"
              size="large"
              loading={loginBusy}
              disabled={!username.trim() || !password}
              onClick={submit}
            >
              {loginBusy ? '正在登录…' : '登录'}
            </Button>
          </div>

          <p className={styles.sessionHint}>登录会话有效期为 24 小时，过期后请重新登录。</p>
        </section>
        <div className={styles.footer}>Coast 企业统一接入 · 安全会话</div>
      </main>
    </div>
  )
}
