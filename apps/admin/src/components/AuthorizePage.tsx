/**
 * 浏览器授权确认页。
 *
 * 场景：桌面端 / CLI 发起登录后，用系统浏览器打开本页。
 * 用户在**浏览器里**完成身份确认，客户端全程不接触密码。
 *
 * 三种状态：
 * 1. 未登录 → 先走登录页，登录成功后自动回到本页继续授权
 * 2. 已登录 + 有待授权码 → 展示客户端信息，用户点「允许」/「拒绝」
 * 3. 处理完成 → 显示结果，提示可以回到客户端
 */

import { useCallback, useEffect, useState } from 'react'

import { Button, Input } from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'
import { ApiError, authorizeDeviceCode, lookupDeviceCode, type DeviceLookup } from '@/lib/apiClient'

import styles from './AuthorizePage.module.css'

interface AuthorizePageProps {
  /** 未登录时跳转登录页，登录后回到授权流程 */
  onNeedLogin: () => void
  /** 返回首页 */
  onBack: () => void
}

type Phase = 'loading' | 'input' | 'confirm' | 'done'

/** 从 URL 读取预填的短码（客户端打开的是 verification_uri_complete） */
function readPresetCode(): string {
  return new URLSearchParams(window.location.search).get('user_code')?.trim() ?? ''
}

export function AuthorizePage({ onNeedLogin, onBack }: AuthorizePageProps) {
  const token = useAuthStore((s) => s.token)
  const user = useAuthStore((s) => s.user)

  /*
   * 初始阶段：
   * - URL 带短码且已登录 → 直接进 loading（避免先闪一下输入框）
   * - 其余 → input
   */
  const [phase, setPhase] = useState<Phase>(() =>
    readPresetCode() && token ? 'loading' : 'input',
  )
  const [codeInput, setCodeInput] = useState(readPresetCode)
  const [info, setInfo] = useState<DeviceLookup | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [result, setResult] = useState<'approved' | 'denied' | null>(null)

  const lookup = useCallback(async (code: string) => {
    if (!code.trim()) return
    setLoading(true)
    setError(null)
    try {
      const data = await lookupDeviceCode(code.trim())
      setInfo(data)
      setPhase('confirm')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '查询授权码失败')
      setPhase('input')
    } finally {
      setLoading(false)
    }
  }, [])

  // 从 URL 带码进入且已登录时，直接查询
  useEffect(() => {
    const preset = readPresetCode()
    if (preset && token) void lookup(preset)
  }, [token, lookup])

  const decide = async (approve: boolean) => {
    if (!token || !info) return
    setLoading(true)
    setError(null)
    try {
      await authorizeDeviceCode(token, info.user_code, approve)
      setResult(approve ? 'approved' : 'denied')
      setPhase('done')
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '操作失败')
    } finally {
      setLoading(false)
    }
  }

  // 未登录：提示先登录（登录后回到本页）
  if (!token || !user) {
    return (
      <div className={styles.page}>
        <div className={styles.card}>
          <div className={styles.brand}>
            <div className={styles.logo}>Z</div>
            <div>
              <div className={styles.brandTitle}>Zhiyao Code</div>
              <div className={styles.brandSub}>设备授权登录</div>
            </div>
          </div>

          <p className={styles.bodyText}>
            有一个设备正在请求登录 Zhiyao Code。请先登录你的账号，再确认这次授权。
          </p>

          {codeInput && (
            <div className={styles.field}>
              <span className={styles.label}>设备代码</span>
              <div className={styles.code}>{codeInput}</div>
            </div>
          )}

          <Button theme="solid" type="primary" size="large" onClick={onNeedLogin} block>
            登录后继续授权
          </Button>

          <div className={styles.footerLinks}>
            <button type="button" className={styles.linkBtn} onClick={onBack}>
              返回首页
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <div className={styles.card}>
        <div className={styles.brand}>
          <div className={styles.logo}>Z</div>
          <div>
            <div className={styles.brandTitle}>Zhiyao Code</div>
            <div className={styles.brandSub}>设备授权登录</div>
          </div>
        </div>

        {phase === 'loading' && (
          <div className={styles.result}>
            <span className={styles.resultHint}>正在读取授权请求…</span>
          </div>
        )}

        {phase === 'input' && (
          <>
            <p className={styles.bodyText}>
              请确认浏览器里显示的设备代码，与你的客户端上显示的一致。
            </p>

            <div className={styles.field}>
              <span className={styles.label}>设备代码</span>
              <Input
                value={codeInput}
                onChange={setCodeInput}
                placeholder="XXXX-XXXX"
                size="large"
                onEnterPress={() => void lookup(codeInput)}
              />
            </div>

            {error && <div className={styles.error}>{error}</div>}

            <Button
              theme="solid"
              type="primary"
              size="large"
              loading={loading}
              disabled={!codeInput.trim()}
              onClick={() => void lookup(codeInput)}
              block
            >
              继续
            </Button>
          </>
        )}

        {phase === 'confirm' && info && (
          <>
            <p className={styles.bodyText}>请确认是否授权以下设备登录你的账号：</p>

            <div className={styles.clientBox}>
              <div className={styles.clientRow}>
                <span className={styles.clientKey}>请求设备</span>
                <span className={styles.clientValue}>{info.client_name || '未知设备'}</span>
              </div>
              <div className={styles.clientRow}>
                <span className={styles.clientKey}>设备代码</span>
                <span className={styles.clientValue}>{info.user_code}</span>
              </div>
              <div className={styles.clientRow}>
                <span className={styles.clientKey}>当前账号</span>
                <span className={styles.clientValue}>{user.displayName || user.username}</span>
              </div>
            </div>

            {error && <div className={styles.error}>{error}</div>}

            <div className={styles.actions}>
              <Button
                theme="borderless"
                type="tertiary"
                size="large"
                disabled={loading}
                onClick={() => void decide(false)}
              >
                拒绝
              </Button>
              <Button
                theme="solid"
                type="primary"
                size="large"
                loading={loading}
                onClick={() => void decide(true)}
              >
                允许登录
              </Button>
            </div>

            <p className={styles.hintText}>如果你没有发起这次登录，请点「拒绝」。</p>
          </>
        )}

        {phase === 'done' && (
          <div className={styles.result}>
            <div
              className={`${styles.resultIcon} ${
                result === 'approved' ? styles.resultIconOk : styles.resultIconFail
              }`}
            >
              {result === 'approved' ? '✓' : '×'}
            </div>
            <span className={styles.resultText}>
              {result === 'approved' ? '已授权，请回到客户端继续' : '已拒绝本次授权'}
            </span>
            <span className={styles.resultHint}>
              可以关闭这个页面了
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
