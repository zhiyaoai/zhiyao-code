/**
 * 移动端登录页。
 *
 * 移动审批台面向团队管理者：登录后查看待审批任务。
 * 注册在 C 端门户完成，这里只做登录。
 */

import { useState } from 'react'

import { Button, Input, Typography } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './LoginPage.module.css'

export function LoginPage() {
  const login = useAuthStore((s) => s.login)
  const loading = useAuthStore((s) => s.loading)
  const error = useAuthStore((s) => s.error)
  const apiBase = useAuthStore((s) => s.apiBase)
  const setApiBase = useAuthStore((s) => s.setApiBase)

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showServer, setShowServer] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!username.trim() || !password) return
    await login(username.trim(), password)
  }

  return (
    <div className={styles.page}>
      <div className={styles.brand}>
        <div className={styles.logo}>Z</div>
        <h1 className={styles.title}>Zhiyao Code</h1>
        <p className={styles.subtitle}>移动审批台</p>
      </div>

      <form className={styles.form} onSubmit={handleSubmit}>
        <div className={styles.field}>
          <label className={styles.label}>用户名</label>
          <Input
            value={username}
            onChange={setUsername}
            placeholder="请输入用户名"
            size="large"
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label}>密码</label>
          <Input
            mode="password"
            autoComplete="current-password"
            value={password}
            onChange={setPassword}
            placeholder="请输入密码"
            size="large"
          />
        </div>

        {error && (
          <Typography.Text type="danger" size="small">
            {error}
          </Typography.Text>
        )}

        <Button
          theme="solid"
          type="primary"
          size="large"
          htmlType="submit"
          loading={loading}
          block
          className={styles.submit}
        >
          登录
        </Button>
      </form>

      <button
        type="button"
        className={styles.serverToggle}
        onClick={() => setShowServer((v) => !v)}
      >
        {showServer ? '收起服务地址' : '服务地址设置'}
      </button>

      {showServer && (
        <div className={styles.serverBox}>
          <Input
            value={apiBase}
            onChange={setApiBase}
            placeholder="http://localhost:8000"
            size="small"
          />
          <Typography.Text type="tertiary" size="small">
            内网部署时填写服务器地址
          </Typography.Text>
        </div>
      )}
    </div>
  )
}
