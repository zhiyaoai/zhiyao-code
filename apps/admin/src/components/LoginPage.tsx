/**
 * Console 登录页。
 *
 * B 端 C 化：不再是「管理后台登录」，而是「工作区登录」。
 * 普通成员也能登录（只是看不到管理区），平台运营登录后额外看到运营区。
 *
 * 布局：左侧品牌叙事 + 右侧登录卡；窄屏（< 900px）收起左侧。
 */

import { useState } from 'react'

import { Button, Input } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './LoginPage.module.css'

interface LoginPageProps {
  onBack?: () => void
  onSwitchToRegister?: () => void
}

/** 左侧品牌区的三条卖点，与 PRD 的定位一致 */
const BRAND_POINTS = [
  '代码与对话数据可全部留在你自己的服务器',
  '内置 Agent 工具链，读写文件、跑命令、审 diff 都在一个窗口里',
  '个人工作区开箱即用，需要时再升级为团队',
]

export function LoginPage({ onBack, onSwitchToRegister }: LoginPageProps) {
  const login = useAuthStore((s) => s.login)
  const setApiBase = useAuthStore((s) => s.setApiBase)
  const loading = useAuthStore((s) => s.loading)
  const error = useAuthStore((s) => s.error)
  const defaultApiBase = useAuthStore((s) => s.apiBase)

  const [showServer, setShowServer] = useState(false)
  const [apiBase, setApiBaseInput] = useState(defaultApiBase)
  const [tenant, setTenant] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setApiBase(apiBase)
    await login({
      username: username.trim(),
      password,
      ...(tenant.trim() ? { tenantSlug: tenant.trim() } : {}),
    })
  }

  return (
    <div className={styles.page}>
      <aside className={styles.brandPane}>
        <div className={styles.brandMark}>
          <span className={styles.brandMarkIcon}>Z</span>
          Zhiyao Code
        </div>

        <div className={styles.brandCopy}>
          <h1 className={styles.brandTitle}>AI 驱动的开发工作台</h1>
          <p className={styles.brandDesc}>
            在同一个窗口里对话、改代码、审改动。所有数据可私有化部署。
          </p>
          <ul className={styles.brandPoints}>
            {BRAND_POINTS.map((point) => (
              <li key={point} className={styles.brandPoint}>
                <span className={styles.brandPointDot} />
                {point}
              </li>
            ))}
          </ul>
        </div>
      </aside>

      <main className={styles.formPane}>
        <form className={styles.card} onSubmit={handleSubmit}>
          <div className={styles.cardHead}>
            <h2 className={styles.cardTitle}>登录工作区</h2>
            <p className={styles.cardDesc}>使用你的账号继续</p>
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="username">
              用户名
            </label>
            <Input
              id="username"
              value={username}
              onChange={setUsername}
              placeholder="请输入用户名"
              size="large"
              autoComplete="username"
            />
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="password">
              密码
            </label>
            <Input
              id="password"
              type="password"
              name="password"
              autoComplete="current-password"
              value={password}
              onChange={setPassword}
              placeholder="请输入密码"
              size="large"
            />
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="tenant">
              工作区标识
              <span className={styles.optional}>选填</span>
            </label>
            <Input
              id="tenant"
              value={tenant}
              onChange={setTenant}
              placeholder="留空自动匹配个人工作区"
              size="large"
            />
          </div>

          {error && <div className={styles.error}>{error}</div>}

          <Button
            theme="solid"
            type="primary"
            size="large"
            htmlType="submit"
            loading={loading}
            className={styles.submit}
            block
          >
            登录
          </Button>

          <div className={styles.footerLinks}>
            {onBack && (
              <button type="button" className={styles.linkBtn} onClick={onBack}>
                返回首页
              </button>
            )}
            {onSwitchToRegister && (
              <button type="button" className={styles.linkBtn} onClick={onSwitchToRegister}>
                没有账号？免费注册
              </button>
            )}
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => setShowServer((v) => !v)}
            >
              {showServer ? '收起服务地址' : '服务地址'}
            </button>
          </div>

          {showServer && (
            <div className={styles.serverBox}>
              <label className={styles.label} htmlFor="apiBase">
                后端地址
              </label>
              <Input
                id="apiBase"
                value={apiBase}
                onChange={setApiBaseInput}
                placeholder="http://localhost:8000"
                size="small"
              />
              <p className={styles.serverHint}>
                自建部署时填你的服务地址；同源反代时留空即可。
              </p>
            </div>
          )}
        </form>
      </main>
    </div>
  )
}
