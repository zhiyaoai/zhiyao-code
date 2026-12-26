/**
 * Console 注册页（手机号 + 短信验证码）。
 *
 * B 端 C 化：注册即创建一个 1 席工作区，赠送初始额度。
 * 之后可随时购买套餐扩容或邀请成员，不需要换产品。
 */

import { useEffect, useState } from 'react'

import { Button, Input, Toast } from '@/semi'
import { ApiError } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './RegisterPage.module.css'

interface RegisterPageProps {
  onBack?: () => void
  onSwitchToLogin?: () => void
}

/** 左侧品牌区卖点，与登录页保持一致 */
const BRAND_POINTS = [
  '注册即创建个人工作区，无需审批',
  '内置 Agent 工具链，开箱即可对话改代码',
  '数据可私有化部署，代码不离开你的服务器',
]

export function RegisterPage({ onBack, onSwitchToLogin }: RegisterPageProps) {
  const register = useAuthStore((s) => s.register)
  const sendSmsCode = useAuthStore((s) => s.sendSmsCode)
  const loading = useAuthStore((s) => s.loading)
  const error = useAuthStore((s) => s.error)
  const clearError = useAuthStore((s) => s.clearError)

  const [phone, setPhone] = useState('')
  const [code, setCode] = useState('')
  const [password, setPassword] = useState('')
  const [countdown, setCountdown] = useState(0)
  const [sending, setSending] = useState(false)

  // 倒计时
  useEffect(() => {
    if (countdown <= 0) return
    const timer = setTimeout(() => setCountdown((v) => v - 1), 1000)
    return () => clearTimeout(timer)
  }, [countdown])

  const handleSendCode = async () => {
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      Toast.warning('请输入正确的手机号')
      return
    }
    setSending(true)
    try {
      const result = await sendSmsCode(phone)
      if (result.debugCode) {
        setCode(result.debugCode)
        Toast.success(`验证码已发送（开发环境：${result.debugCode}）`)
      } else {
        Toast.success('验证码已发送')
      }
      setCountdown(60)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '发送失败')
    } finally {
      setSending(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    clearError()

    if (!/^1[3-9]\d{9}$/.test(phone)) {
      Toast.warning('请输入正确的手机号')
      return
    }
    if (code.length !== 6) {
      Toast.warning('请输入 6 位验证码')
      return
    }
    if (password.length < 8) {
      Toast.warning('密码至少 8 位')
      return
    }

    await register({ phone, code, password })
  }

  return (
    <div className={styles.page}>
      <aside className={styles.brandPane}>
        <div className={styles.brandMark}>
          <span className={styles.brandMarkIcon}>Z</span>
          Zhiyao Code
        </div>

        <div className={styles.brandCopy}>
          <h1 className={styles.brandTitle}>创建你的工作区</h1>
          <p className={styles.brandDesc}>
            手机号注册即得免费额度，无需付费。之后可随时购买套餐或邀请成员。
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
            <h2 className={styles.cardTitle}>创建账号</h2>
            <p className={styles.cardDesc}>注册后自动创建个人工作区</p>
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="phone">
              手机号
            </label>
            <Input
              id="phone"
              value={phone}
              onChange={setPhone}
              placeholder="请输入手机号"
              size="large"
              autoComplete="tel"
            />
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="code">
              验证码
            </label>
            <div className={styles.codeRow}>
              <Input
                id="code"
                value={code}
                onChange={setCode}
                placeholder="6 位验证码"
                size="large"
              />
              <Button
                size="large"
                onClick={() => void handleSendCode()}
                disabled={countdown > 0}
                loading={sending}
              >
                {countdown > 0 ? `${countdown}s` : '获取验证码'}
              </Button>
            </div>
          </div>

          <div className={styles.field}>
            <label className={styles.label} htmlFor="password">
              设置密码
            </label>
            <Input
              id="password"
              mode="password"
              autoComplete="new-password"
              value={password}
              onChange={setPassword}
              placeholder="至少 8 位"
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
            注册并进入工作区
          </Button>

          <div className={styles.footerLinks}>
            {onBack && (
              <button type="button" className={styles.linkBtn} onClick={onBack}>
                返回首页
              </button>
            )}
            {onSwitchToLogin && (
              <button type="button" className={styles.linkBtn} onClick={onSwitchToLogin}>
                已有账号？登录
              </button>
            )}
          </div>
        </form>
      </main>
    </div>
  )
}
