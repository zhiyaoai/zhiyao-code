/**
 * 系统设置页：支付渠道 / 短信服务 / SSO。
 *
 * 设计原则：全部配置化。未配置时各服务走沙箱或 mock 通道，
 * 配置并启用后自动切换为真实通道，无需改代码或重启。
 *
 * 表单控件全部用 Semi（Select / Checkbox / TextArea / Input），
 * 不再用原生 `<select>` / `<input type="checkbox">` / `<textarea>`：
 * 原生控件的圆角、边框、聚焦态、勾选样式都与 Semi 不同，
 * 同一张卡片里并排时肉眼可见地不齐。
 *
 * 标签排版仍用本地的 `Field` 而不是 Semi Form：Semi Form 的
 * 条件类型在 `exactOptionalPropertyTypes` 下会触发 TS2589，
 * 且本项目表单都是「受控 state + 提交时手工校验」，
 * 用不上 Form 的字段级校验与数据流。
 */

import { useCallback, useEffect, useState } from 'react'

import { LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  fetchPaymentConfigs,
  fetchSmsConfigs,
  fetchSsoConfigs,
  savePaymentConfig,
  saveSmsConfig,
  saveSsoConfig,
  type PaymentConfigItem,
  type SmsConfigItem,
  type SsoConfigItem,
} from '@/lib/apiClient'
import {
  Banner,
  Button,
  Checkbox,
  Input,
  Select,
  Space,
  Tabs,
  Tag,
  TextArea,
  Toast,
  Typography,
} from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './SettingsPage.module.css'

type Tab = 'payment' | 'sms' | 'sso'

const TAB_LIST = [
  { itemKey: 'payment', tab: '支付渠道' },
  { itemKey: 'sms', tab: '短信服务' },
  { itemKey: 'sso', tab: '单点登录' },
]

/** 表单行：标签在上、控件在下，与 Semi 表单的 vertical 布局一致 */
function Field({
  label,
  children,
  error,
}: {
  label: string
  children: React.ReactNode
  /** 错误文案：渲染在控件下方，红色小字 */
  error?: string | null
}) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
      {error && (
        <Typography.Text type="danger" size="small">
          {error}
        </Typography.Text>
      )}
    </div>
  )
}

export function SettingsPage() {
  const [tab, setTab] = useState<Tab>('payment')

  return (
    <Page maxWidth={960}>
      <PageHeader
        title="系统设置"
        description="配置外部服务凭证，未配置时自动使用沙箱 / 模拟通道"
      />

      <Tabs
        type="line"
        activeKey={tab}
        onChange={(key) => setTab(key as Tab)}
        tabList={TAB_LIST}
      />

      {tab === 'payment' && <PaymentSection />}
      {tab === 'sms' && <SmsSection />}
      {tab === 'sso' && <SsoSection />}
    </Page>
  )
}

/** 当前各渠道的启用状态：一行 Tag，避免用户翻表单才知道配了什么 */
function CurrentState({
  items,
}: {
  items: Array<{ label: string; enabled: boolean; secret: boolean }>
}) {
  return (
    <Space wrap spacing={8} className={styles.currentState}>
      {items.length === 0 ? (
        <Tag color="grey" size="small">
          尚未配置
        </Tag>
      ) : (
        items.map((item) => (
          <Tag key={item.label} color={item.enabled ? 'green' : 'grey'} size="small">
            {item.label}：{item.enabled ? '已启用' : '未启用'}
            {item.secret ? ' · 密钥已配置' : ''}
          </Tag>
        ))
      )}
    </Space>
  )
}

// ==================== 支付 ====================

const PAYMENT_PROVIDERS = [
  { label: '微信支付', value: 'wechat' },
  { label: '支付宝', value: 'alipay' },
]

function PaymentSection() {
  const token = useAuthStore((s) => s.token)
  const [mode, setMode] = useState('sandbox')
  const [items, setItems] = useState<PaymentConfigItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  const [provider, setProvider] = useState('wechat')
  const [enabled, setEnabled] = useState(false)
  const [appId, setAppId] = useState('')
  const [merchantId, setMerchantId] = useState('')
  const [notifyUrl, setNotifyUrl] = useState('')
  const [secret, setSecret] = useState('')

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const result = await fetchPaymentConfigs(token)
      setItems(result.items)
      setMode(result.mode)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const handleSave = async () => {
    if (!token) return
    setBusy(true)
    try {
      await savePaymentConfig(token, provider, {
        enabled,
        app_id: appId || null,
        merchant_id: merchantId || null,
        notify_url: notifyUrl || null,
        ...(secret ? { secret } : {}),
      })
      Toast.success('支付配置已保存')
      setSecret('')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <SectionCard>
        <LoadingBlock />
      </SectionCard>
    )
  }

  return (
    <SectionCard>
      <Banner
        type={mode === 'live' ? 'success' : 'info'}
        description={
          mode === 'live'
            ? '已启用真实支付渠道，订单将走真实扣款流程。'
            : '当前为沙箱模式：订单可用「沙箱支付」模拟成功，不产生真实扣款。配置并启用真实渠道后自动切换。'
        }
        closeIcon={null}
        style={{ marginBottom: 16 }}
      />

      <CurrentState
        items={items.map((item) => ({
          label: item.provider,
          enabled: item.enabled,
          secret: item.secret_configured,
        }))}
      />

      <div className={styles.form}>
        <Field label="支付渠道">
          <Select
            value={provider}
            optionList={PAYMENT_PROVIDERS}
            onChange={setProvider}
            style={{ width: '100%' }}
          />
        </Field>

        <Field label="启用">
          <Checkbox checked={enabled} onChange={(e) => setEnabled(Boolean(e.target.checked))}>
            启用该渠道
          </Checkbox>
        </Field>

        <Field label="AppID">
          <Input value={appId} onChange={setAppId} placeholder="微信 AppID / 支付宝 AppID" />
        </Field>

        <Field label="商户号（微信必填）">
          <Input value={merchantId} onChange={setMerchantId} placeholder="商户号 mch_id" />
        </Field>

        <Field label="回调地址">
          <Input
            value={notifyUrl}
            onChange={setNotifyUrl}
            placeholder="https://your-domain.com/api/client/payments/notify/wechat"
          />
        </Field>

        <Field label="API 密钥（留空表示不修改）">
          <Input
            mode="password"
            autoComplete="new-password"
            value={secret}
            onChange={setSecret}
            placeholder="微信 v3 密钥 / 支付宝应用私钥"
          />
        </Field>

        <div className={styles.actions}>
          <Button theme="solid" type="primary" onClick={() => void handleSave()} loading={busy}>
            保存配置
          </Button>
        </div>
      </div>
    </SectionCard>
  )
}

// ==================== 短信 ====================

const SMS_PROVIDERS = [
  { label: '阿里云短信', value: 'aliyun' },
  { label: '腾讯云短信', value: 'tencent' },
  { label: 'Mock（仅开发）', value: 'mock' },
]

function SmsSection() {
  const token = useAuthStore((s) => s.token)
  const [mode, setMode] = useState('mock')
  const [items, setItems] = useState<SmsConfigItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  const [provider, setProvider] = useState('aliyun')
  const [enabled, setEnabled] = useState(false)
  const [accessKeyId, setAccessKeyId] = useState('')
  const [signName, setSignName] = useState('')
  const [templateCode, setTemplateCode] = useState('')
  const [secret, setSecret] = useState('')

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      const result = await fetchSmsConfigs(token)
      setItems(result.items)
      setMode(result.mode)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const handleSave = async () => {
    if (!token) return
    setBusy(true)
    try {
      await saveSmsConfig(token, provider, {
        enabled,
        access_key_id: accessKeyId || null,
        sign_name: signName || null,
        template_code: templateCode || null,
        ...(secret ? { access_key_secret: secret } : {}),
      })
      Toast.success('短信配置已保存')
      setSecret('')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <SectionCard>
        <LoadingBlock />
      </SectionCard>
    )
  }

  return (
    <SectionCard>
      <Banner
        type={mode === 'live' ? 'success' : 'info'}
        description={
          mode === 'live'
            ? '已启用真实短信服务商。'
            : '当前为 Mock 模式：验证码写入服务端日志，并在开发环境响应中回显，便于联调。'
        }
        closeIcon={null}
        style={{ marginBottom: 16 }}
      />

      <CurrentState
        items={items.map((item) => ({
          label: item.provider,
          enabled: item.enabled,
          secret: item.secret_configured,
        }))}
      />

      <div className={styles.form}>
        <Field label="服务商">
          <Select
            value={provider}
            optionList={SMS_PROVIDERS}
            onChange={setProvider}
            style={{ width: '100%' }}
          />
        </Field>

        <Field label="启用">
          <Checkbox checked={enabled} onChange={(e) => setEnabled(Boolean(e.target.checked))}>
            启用该服务商
          </Checkbox>
        </Field>

        <Field label="AccessKey ID">
          <Input value={accessKeyId} onChange={setAccessKeyId} placeholder="AccessKey ID" />
        </Field>

        <Field label="签名">
          <Input value={signName} onChange={setSignName} placeholder="短信签名，如「Zhiyao Code」" />
        </Field>

        <Field label="模板 Code">
          <Input
            value={templateCode}
            onChange={setTemplateCode}
            placeholder="如 SMS_123456789"
          />
        </Field>

        <Field label="AccessKey Secret（留空表示不修改）">
          <Input
            mode="password"
            autoComplete="new-password"
            value={secret}
            onChange={setSecret}
            placeholder="AccessKey Secret"
          />
        </Field>

        <div className={styles.actions}>
          <Button theme="solid" type="primary" onClick={() => void handleSave()} loading={busy}>
            保存配置
          </Button>
        </div>
      </div>
    </SectionCard>
  )
}

// ==================== SSO ====================

const SSO_TYPES = [
  { label: 'LDAP / AD', value: 'ldap' },
  { label: 'OIDC', value: 'oidc' },
]

const DEFAULT_SSO_CONFIG = `{
  "server_url": "ldap://ad.company.com:389",
  "base_dn": "dc=company,dc=com",
  "bind_dn": "cn=svc,dc=company,dc=com",
  "display_name": "企业账号登录"
}`

function SsoSection() {
  const token = useAuthStore((s) => s.token)
  const [items, setItems] = useState<SsoConfigItem[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)

  const [ssoType, setSsoType] = useState('ldap')
  const [enabled, setEnabled] = useState(false)
  const [configText, setConfigText] = useState(DEFAULT_SSO_CONFIG)
  const [secret, setSecret] = useState('')
  const [configError, setConfigError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      setItems(await fetchSsoConfigs(token))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    void load()
  }, [load])

  const handleSave = async () => {
    if (!token) return

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(configText) as Record<string, unknown>
      setConfigError(null)
    } catch (err) {
      setConfigError(`JSON 格式错误：${(err as Error).message}`)
      return
    }

    setBusy(true)
    try {
      await saveSsoConfig(token, ssoType, {
        enabled,
        config: parsed,
        ...(secret ? { secret } : {}),
      })
      Toast.success('SSO 配置已保存')
      setSecret('')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <SectionCard>
        <LoadingBlock />
      </SectionCard>
    )
  }

  return (
    <SectionCard>
      <Banner
        type="info"
        description="未启用 SSO 时使用本地账号密码登录。启用后登录页会出现「企业账号登录」入口。"
        closeIcon={null}
        style={{ marginBottom: 16 }}
      />

      <CurrentState
        items={items.map((item) => ({
          label: item.type.toUpperCase(),
          enabled: item.enabled,
          secret: item.secret_configured,
        }))}
      />

      <div className={styles.form}>
        <Field label="类型">
          <Select
            value={ssoType}
            optionList={SSO_TYPES}
            onChange={setSsoType}
            style={{ width: '100%' }}
          />
        </Field>

        <Field label="启用">
          <Checkbox checked={enabled} onChange={(e) => setEnabled(Boolean(e.target.checked))}>
            启用该 SSO
          </Checkbox>
        </Field>

        {/* JSON 配置：等宽字体 + 宽松行高便于逐行核对；错误提示走 Field 的 error */}
        <Field label="配置（JSON）" error={configError}>
          <TextArea
            value={configText}
            rows={10}
            className={styles.configTextArea}
            onChange={setConfigText}
          />
        </Field>

        <Field label="绑定密码 / Client Secret（留空表示不修改）">
          <Input
            mode="password"
            autoComplete="new-password"
            value={secret}
            onChange={setSecret}
            placeholder="LDAP bind 密码或 OIDC client_secret"
          />
        </Field>

        <div className={styles.actions}>
          <Button theme="solid" type="primary" onClick={() => void handleSave()} loading={busy}>
            保存配置
          </Button>
        </div>
      </div>
    </SectionCard>
  )
}
