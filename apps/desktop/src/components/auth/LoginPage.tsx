/**
 * 登录页：浏览器授权登录（设备码流程）。
 *
 * 为什么不再让用户在本窗口里输密码：
 * - 密码进应用内窗口，意味着应用需要处理明文密码、记住密码、
 *   密码管理器也无法介入，安全与体验都差
 * - 浏览器授权是 IDE / CLI 类工具的通行做法（VS Code、GitHub CLI 等）
 *
 * 流程：
 * 1. 点击登录 → 向后端申请设备码
 * 2. 用系统浏览器打开验证页（带上短码，用户无需手抄）
 * 3. 本页显示短码 + 「已在浏览器完成授权」按钮，同时后台轮询
 * 4. 拿到令牌后自动进入工作台
 *
 * 纯浏览器调试环境（无 desktopAPI）下没有 openExternal，
 * 退化为「复制链接手动打开」，功能仍可用。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { Button, Typography } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './LoginPage.module.css'

/** 轮询上限：略大于后端 10 分钟有效期 */
const MAX_POLL_MS = 11 * 60 * 1000

export function LoginPage() {
  const startDeviceLogin = useAuthStore((s) => s.startDeviceLogin)
  const pollDeviceLogin = useAuthStore((s) => s.pollDeviceLogin)
  const cancelDeviceLogin = useAuthStore((s) => s.cancelDeviceLogin)
  const loading = useAuthStore((s) => s.loading)
  const error = useAuthStore((s) => s.error)
  const device = useAuthStore((s) => s.device)
  const clearError = useAuthStore((s) => s.clearError)

  const [copied, setCopied] = useState(false)
  const pollTimer = useRef<number | null>(null)

  /** 打开验证页：优先系统浏览器，纯浏览器环境退化为新标签页 */
  const openVerification = useCallback(async (url: string) => {
    const w = window.desktopAPI?.window
    if (w) {
      const result = await w.openExternal(url)
      if (!result.ok) window.open(url, '_blank', 'noopener,noreferrer')
      return
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }, [])

  const handleStart = async () => {
    clearError()
    setCopied(false)
    const started = await startDeviceLogin()
    if (!started) return
    const url = useAuthStore.getState().device?.verificationUriComplete
    if (url) await openVerification(url)
  }

  /*
   * 轮询：拿到设备码后按后端给的 interval 定时查询。
   * 用 setTimeout 递归而不是 setInterval，避免上一次请求未返回时叠加请求。
   */
  useEffect(() => {
    if (!device) return
    let stopped = false
    const startedAt = Date.now()

    const tick = async () => {
      if (stopped) return
      if (Date.now() - startedAt > MAX_POLL_MS) {
        cancelDeviceLogin()
        return
      }
      const status = await pollDeviceLogin()
      if (stopped) return
      if (status === 'pending') {
        const interval = useAuthStore.getState().device?.interval ?? 5
        pollTimer.current = window.setTimeout(() => void tick(), interval * 1000)
      }
      // authorized / denied / expired 由 store 内部清理状态，不再继续轮询
    }

    pollTimer.current = window.setTimeout(() => void tick(), (device.interval || 5) * 1000)
    return () => {
      stopped = true
      if (pollTimer.current !== null) window.clearTimeout(pollTimer.current)
    }
  }, [device, pollDeviceLogin, cancelDeviceLogin])

  const copyCode = async () => {
    if (!device) return
    try {
      await navigator.clipboard.writeText(device.userCode)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // 剪贴板不可用时用户仍可手抄，不打断流程
    }
  }

  return (
    <div className={styles.container}>
      <div className={styles.card}>
        <div className={styles.brand}>
          <Typography.Title heading={3} style={{ margin: 0 }}>
            Zhiyao Code
          </Typography.Title>
          <Typography.Text type="tertiary" size="small">
            登录以开始使用 AI 编程助手
          </Typography.Text>
        </div>

        <div className={styles.form}>
          {!device ? (
            <>
              <Typography.Text type="tertiary" size="small">
                点击下方按钮，会在你的浏览器里打开登录页面。
                完成登录后会自动回到这里，无需在此输入密码。
              </Typography.Text>

              {error && <div className={styles.error}>{error}</div>}

              <Button
                theme="solid"
                type="primary"
                block
                loading={loading}
                onClick={() => void handleStart()}
              >
                在浏览器中登录
              </Button>
            </>
          ) : (
            <>
              <Typography.Text type="tertiary" size="small">
                已在浏览器中打开授权页面。确认下方代码与浏览器显示一致后，点击「允许登录」。
              </Typography.Text>

              <div className={styles.deviceCodeBox}>
                <span className={styles.deviceCodeLabel}>设备代码</span>
                <span className={styles.deviceCode}>{device.userCode}</span>
                <button type="button" className={styles.copyBtn} onClick={() => void copyCode()}>
                  {copied ? '已复制' : '复制代码'}
                </button>
              </div>

              <Typography.Text type="tertiary" size="small">
                浏览器没有自动打开？点击下面按钮重新打开，或手动访问：
                <br />
                <span className={styles.uri}>{device.verificationUri}</span>
              </Typography.Text>

              {error && <div className={styles.error}>{error}</div>}

              <Button
                theme="borderless"
                type="tertiary"
                block
                onClick={() => void openVerification(device.verificationUriComplete)}
              >
                重新打开浏览器
              </Button>

              <Button theme="borderless" type="tertiary" block onClick={cancelDeviceLogin}>
                取消
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
