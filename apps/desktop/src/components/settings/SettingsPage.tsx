/**
 * 设置页。
 *
 * 布局对齐参考图：左侧分组导航 + 右侧内容区，占据编辑器区域，
 * 文件树、对话、终端保持原样（设置不是全屏模态）。
 *
 * 设计原则：
 * 1. **只放真正生效的设置项**。没有实现支持的开关不放——
 *    改了没反应比没有开关更糟，用户会失去对设置的信任。
 * 2. 每项设置立即生效并持久化，不设「保存」按钮。
 *    IDE 的设置是高频微调，多一步确认就是打断。
 * 3. 分组按「用户心智」而不是代码模块：账号、模型、通用、编辑器、审批、MCP、关于。
 */

import { useEffect, useMemo, useState } from 'react'

import { shortcutLabel, SHORTCUTS } from '@/hooks/useGlobalShortcuts'
import {
  Button,
  IconCodeStroked,
  IconCreditCardStroked,
  IconGlobeStroked,
  IconKeyStroked,
  IconPlusStroked,
  IconShieldStroked,
  IconUserStroked,
  Input,
  Select,
  Switch,
  Tag,
  Toast,
  Typography,
} from '@/semi'
import { IconAgentLinear, IconInfoLinear, IconPuzzleLinear } from '@/components/icons/LinearIcons'
import {
  fetchPlatformSkills,
  installPlatformSkill,
  isNewerVersion,
  isSkillsApiAvailable,
  loadDisabledSkills,
  loadInstalledRecords,
  saveDisabledSkills,
  uninstallPlatformSkill,
  type PlatformSkill,
  type SkillEntry,
} from '@/lib/skills'
import {
  ApiError,
  createMemory,
  deleteMemory,
  fetchMemories,
  fetchModels,
  fetchQuota,
  updateMemory,
  type MemoryCategory,
  type MemoryItem,
  type MemoryScope,
  type ModelInfo,
  type QuotaInfo,
} from '@/lib/apiClient'
import {
  loadMcpConfigs,
  resetMcpConnections,
  saveMcpConfigs,
  testMcpServer,
} from '@/lib/mcp'
import { getZoomFactor, zoomBy, zoomReset } from '@/lib/zoom'
import { useAuthStore } from '@/stores/useAuthStore'
import {
  APPROVAL_MODE_DESC,
  APPROVAL_MODE_LABELS,
  useApprovalStore,
} from '@/stores/useApprovalStore'
import { useCustomModelStore } from '@/stores/useCustomModelStore'
import { FONT_SIZE_MAX, FONT_SIZE_MIN, useEditorStore } from '@/stores/useEditorStore'
import { useThemeStore } from '@/stores/useThemeStore'
import { useWorkspaceStore } from '@/stores/useWorkspaceStore'

import styles from './SettingsPage.module.css'

import type { ApprovalMode } from '@zhiyao/agent-core'
import type { InstalledSkillRecord, McpServerConfig, McpTransport } from '../../../shared/ipc.js'

/** 设置分组 */
type SectionId =
  | 'account'
  | 'model'
  | 'memory'
  | 'general'
  | 'editor'
  | 'approval'
  | 'mcp'
  | 'skills'
  | 'about'

interface Section {
  id: SectionId
  label: string
  /** 图标组件：Semi 图标与自绘线性图标混用，只取共同契约 */
  icon: (props: { size?: 'small' | 'default' | 'large'; className?: string }) => React.ReactNode
}

const SECTIONS: Section[] = [
  { id: 'account', label: '账号', icon: IconUserStroked },
  { id: 'model', label: '模型', icon: IconKeyStroked },
  { id: 'memory', label: '规则与记忆', icon: IconShieldStroked },
  { id: 'general', label: '通用', icon: IconGlobeStroked },
  { id: 'editor', label: '编辑器', icon: IconCodeStroked },
  { id: 'approval', label: '权限审批', icon: IconShieldStroked },
  { id: 'mcp', label: 'MCP 服务器', icon: IconPuzzleLinear },
  { id: 'skills', label: '技能', icon: IconAgentLinear },
  { id: 'about', label: '关于', icon: IconInfoLinear },
]

const APPROVAL_OPTIONS: Array<{ value: ApprovalMode; label: string }> = (
  ['manual', 'auto', 'full'] as const
).map((value) => ({ value, label: APPROVAL_MODE_LABELS[value] }))

/** 单个设置行：左侧标题 + 说明，右侧控件 */
function SettingRow({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: React.ReactNode
}) {
  return (
    <div className={styles.row}>
      <div className={styles.rowLabel}>
        <span className={styles.rowTitle}>{title}</span>
        {description && <span className={styles.rowDesc}>{description}</span>}
      </div>
      <div className={styles.rowControl}>{children}</div>
    </div>
  )
}

/** 分组标题 */
function SectionTitle({ title, description }: { title: string; description?: string }) {
  return (
    <div className={styles.sectionTitle}>
      <h2 className={styles.sectionTitleText}>{title}</h2>
      {description && <p className={styles.sectionTitleDesc}>{description}</p>}
    </div>
  )
}

export function SettingsPage() {
  const [active, setActive] = useState<SectionId>('account')

  /*
   * 不画返回导航（用户反馈）：设置页已经是**标签页**，
   * 关闭它用标签栏的 × 或 Esc 即可，顶部再挂一条「‹ 设置」是重复入口。
   * 那条横条还白占 32px 高度，让内容区在小窗口下更局促。
   */
  return (
    <div className={styles.container}>
      <div className={styles.body}>
        <nav className={styles.nav} aria-label="设置分组">
          {SECTIONS.map((section) => {
            const Icon = section.icon
            return (
              <button
                key={section.id}
                type="button"
                className={`${styles.navItem} ${active === section.id ? styles.navItemActive : ''}`}
                aria-current={active === section.id}
                title={section.label}
                aria-label={section.label}
                onClick={() => setActive(section.id)}
              >
                <Icon size="small" />
                <span className={styles.navLabel}>{section.label}</span>
              </button>
            )
          })}
        </nav>

        <div className={styles.content}>
          {active === 'account' && <AccountSection />}
          {active === 'model' && <ModelSection />}
          {active === 'memory' && <MemorySection />}
          {active === 'general' && <GeneralSection />}
          {active === 'editor' && <EditorSection />}
          {active === 'approval' && <ApprovalSection />}
          {active === 'mcp' && <McpSection />}
          {active === 'skills' && <SkillsSection />}
          {active === 'about' && <AboutSection />}
        </div>
      </div>
    </div>
  )
}

/* ==================== 账号 ==================== */

function AccountSection() {
  const user = useAuthStore((s) => s.user)
  const tenant = useAuthStore((s) => s.tenant)
  const token = useAuthStore((s) => s.token)
  const apiBase = useAuthStore((s) => s.apiBase)
  const logout = useAuthStore((s) => s.logout)

  const [quota, setQuota] = useState<QuotaInfo | null>(null)

  useEffect(() => {
    if (!token) return
    let cancelled = false
    void fetchQuota(token)
      .then((q) => {
        if (!cancelled) setQuota(q)
      })
      .catch(() => {
        if (!cancelled) setQuota(null)
      })
    return () => {
      cancelled = true
    }
  }, [token])

  const displayName = user?.displayName || user?.username || '未登录'

  return (
    <div className={styles.section}>
      <SectionTitle title="账号" description="当前登录身份与工作区信息" />

      <div className={styles.card}>
        <div className={styles.profile}>
          <span className={styles.avatar}>{displayName.slice(0, 1).toUpperCase()}</span>
          <div className={styles.profileMeta}>
            <span className={styles.profileName}>{displayName}</span>
            <span className={styles.profileSub}>
              {tenant?.name ?? '个人工作区'}
              {user?.role === 'owner' && ' · 所有者'}
              {user?.role === 'admin' && ' · 管理员'}
            </span>
          </div>
        </div>

        <div className={styles.divider} />

        <SettingRow title="服务端地址" description="桌面端连接的后端 API 根地址">
          <span className={styles.monoValue}>{apiBase}</span>
        </SettingRow>

        <SettingRow
          title="可用额度"
          description={
            quota?.unlimited
              ? '当前使用自有 Key，不消耗平台额度'
              : '使用平台 Key 时按 Token 扣减'
          }
        >
          <span className={styles.monoValue}>
            {quota ? (quota.unlimited ? '不限量' : quota.balance.toLocaleString()) : '—'}
          </span>
        </SettingRow>

        <SettingRow title="计费模式" description="由本次调用使用的 Key 归属决定">
          <Tag size="small" color={quota?.unlimited ? 'green' : 'blue'}>
            {quota?.unlimited ? 'BYOK 自有 Key' : '平台模型池'}
          </Tag>
        </SettingRow>
      </div>

      <div className={styles.card}>
        <SettingRow title="退出登录" description="清除本机登录态，需要重新输入账号">
          <Button type="danger" theme="light" size="small" onClick={() => void logout()}>
            退出登录
          </Button>
        </SettingRow>
      </div>
    </div>
  )
}

/* ==================== 模型 ==================== */

function ModelSection() {
  const token = useAuthStore((s) => s.token)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!token) return
    let cancelled = false
    setLoading(true)
    void fetchModels(token)
      .then((list) => {
        if (!cancelled) setModels(list)
      })
      .catch(() => {
        if (!cancelled) setModels([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [token])

  return (
    <div className={styles.section}>
      <SectionTitle
        title="模型"
        description="平台模型由管理员配置；我的模型直连上游、不扣积分"
      />

      <div className={styles.card}>
        {loading && <p className={styles.hint}>加载中…</p>}
        {!loading && models.length === 0 && (
          <p className={styles.hint}>
            当前没有平台模型。可以在下方添加自己的模型，或联系平台管理员。
          </p>
        )}

        {models.length > 0 && (
          /*
           * 三列表格（对齐参考图 2）：模型 / 服务商 / 操作。
           * 用自绘 div 表格而不是 Semi Table：这里没有排序、分页、
           * 多选等需求，Table 的交互与样式都要再覆盖一遍，反而更重。
           */
          <div className={styles.modelTable} role="table">
            <div className={styles.modelTableHead} role="row">
              <span role="columnheader">模型</span>
              <span role="columnheader">服务商</span>
              <span role="columnheader">操作</span>
            </div>
            {models.map((model) => (
              <div key={model.id} className={styles.modelTableRow} role="row">
                <span className={styles.modelTableCell} role="cell">
                  <span className={styles.modelName}>
                    {model.name}
                    {model.is_default && (
                      <Tag size="small" color="blue" className={styles.modelTag}>
                        默认
                      </Tag>
                    )}
                  </span>
                  <span className={styles.modelSub}>{model.model_name}</span>
                </span>
                <span className={`${styles.modelTableCell} ${styles.modelCellMuted}`} role="cell">
                  {model.provider}
                </span>
                <span className={`${styles.modelTableCell} ${styles.modelCellMuted}`} role="cell">
                  {(model.credit_multiplier ?? 1).toFixed(2)}×
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <MyModelsCard />
    </div>
  )
}

/* ==================== 我的模型（BYOK 直连） ==================== */

/** 表单初值 */
const EMPTY_DRAFT = {
  name: '',
  model: '',
  baseUrl: '',
  apiKey: '',
  contextWindow: '128000',
  maxTokens: '8192',
  // 留空 = 用上游默认值 / 运行时默认轮数，不强制覆盖
  temperature: '',
  maxIterations: '',
  // 思考强度：参数路径 + 逗号分隔的可选值，留空表示不发送
  thinkingParam: '',
  thinkingValues: '',
}

/** 把「逗号分隔的可选值」拆成数组（中英文逗号都支持） */
function splitThinkingValues(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 自定义模型管理。
 *
 * Key 用 safeStorage 加密后存本地，永远不上传后端；
 * 使用时直连上游，不经过平台计费链路，因此不扣积分。
 */
function MyModelsCard() {
  const models = useCustomModelStore((s) => s.models)
  const addModel = useCustomModelStore((s) => s.addModel)
  const updateModel = useCustomModelStore((s) => s.updateModel)
  const removeModel = useCustomModelStore((s) => s.removeModel)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState({ ...EMPTY_DRAFT })
  const [busy, setBusy] = useState(false)

  const resetForm = () => {
    setEditingId(null)
    setDraft({ ...EMPTY_DRAFT })
  }

  const startEdit = (id: string) => {
    const m = models.find((x) => x.id === id)
    if (!m) return
    setEditingId(id)
    // Key 不回显：留空表示不修改
    setDraft({
      name: m.name,
      model: m.model,
      baseUrl: m.baseUrl,
      apiKey: '',
      contextWindow: String(m.contextWindow),
      maxTokens: String(m.maxTokens),
      temperature: m.temperature !== undefined ? String(m.temperature) : '',
      maxIterations: m.maxIterations !== undefined ? String(m.maxIterations) : '',
      thinkingParam: m.thinkingParam ?? '',
      thinkingValues: (m.thinkingValues ?? []).join(', '),
    })
  }

  const handleSave = async () => {
    if (!draft.name.trim() || !draft.model.trim() || !draft.baseUrl.trim()) {
      Toast.warning('名称、模型名、接口地址不能为空')
      return
    }
    if (!editingId && !draft.apiKey.trim()) {
      Toast.warning('新增模型必须填写 API Key')
      return
    }
    const contextWindow = Number(draft.contextWindow)
    const maxTokens = Number(draft.maxTokens)
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
      Toast.warning('上下文窗口必须是正整数')
      return
    }
    if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
      Toast.warning('输出上限必须是正整数')
      return
    }
    /*
     * 温度与轮数都是可选项：留空表示不覆盖默认值。
     * 填了就必须落在合理区间，避免把 0~2 以外的值发给上游被 400。
     */
    let temperature: number | undefined
    if (draft.temperature.trim()) {
      temperature = Number(draft.temperature)
      if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
        Toast.warning('温度必须是 0~2 之间的数值（留空用上游默认值）')
        return
      }
    }
    let maxIterations: number | undefined
    if (draft.maxIterations.trim()) {
      maxIterations = Number(draft.maxIterations)
      if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 1000) {
        Toast.warning('工具调用轮数必须是 1~1000 的整数（留空用默认 200）')
        return
      }
    }

    setBusy(true)
    try {
      /*
       * 用条件展开而不是传 undefined：
       * exactOptionalPropertyTypes 下 `temperature: undefined` 与
       * 「没有 temperature 字段」是两种不同类型，前者不满足可选属性。
       */
      const payload = {
        name: draft.name,
        model: draft.model,
        baseUrl: draft.baseUrl,
        contextWindow,
        maxTokens,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(maxIterations !== undefined ? { maxIterations } : {}),
        ...(draft.thinkingParam.trim() ? { thinkingParam: draft.thinkingParam.trim() } : {}),
        ...(splitThinkingValues(draft.thinkingValues).length
          ? { thinkingValues: splitThinkingValues(draft.thinkingValues) }
          : {}),
      }
      if (editingId) {
        await updateModel(editingId, {
          ...payload,
          ...(draft.apiKey.trim() ? { apiKey: draft.apiKey } : {}),
        })
        Toast.success('已更新')
      } else {
        await addModel({ ...payload, apiKey: draft.apiKey })
        Toast.success('已添加，可在对话面板底部选择')
      }
      resetForm()
    } catch (err) {
      Toast.error(err instanceof Error ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={styles.card}>
      <div className={styles.cardHeader}>
        <div>
          <span className={styles.cardTitle}>我的模型</span>
          <p className={styles.cardDesc}>
            直连上游、不扣平台积分。Key 加密保存在本机，不会上传。
          </p>
        </div>
        {editingId && (
          <Button size="small" theme="borderless" onClick={resetForm}>
            取消编辑
          </Button>
        )}
      </div>

      {models.length === 0 && !editingId && (
        <p className={styles.hint}>还没有自定义模型。填下面的表单即可添加一个。</p>
      )}

      {models.map((m) => (
        <div key={m.id} className={styles.modelRow}>
          <div className={styles.modelInfo}>
            <span className={styles.modelName}>
              {m.name}
              <Tag size="small" color="green" className={styles.modelTag}>
                不扣积分
              </Tag>
            </span>
            <span className={styles.modelSub}>
              {m.model} · {m.baseUrl}
            </span>
          </div>
          <div className={styles.modelMeta}>
            <span>上下文 {(m.contextWindow / 1000).toFixed(0)}K</span>
            <Button size="small" theme="borderless" onClick={() => startEdit(m.id)}>
              编辑
            </Button>
            <Button
              size="small"
              theme="borderless"
              type="danger"
              onClick={() => {
                if (window.confirm(`确认删除「${m.name}」？`)) removeModel(m.id)
              }}
            >
              删除
            </Button>
          </div>
        </div>
      ))}

      <div className={styles.modelForm}>
        <div className={styles.formRow}>
          <Field label="显示名称">
            <Input
              value={draft.name}
              onChange={(v) => setDraft((d) => ({ ...d, name: v }))}
              size="small"
              placeholder="例如 DeepSeek 官方"
            />
          </Field>
          <Field label="模型名">
            <Input
              value={draft.model}
              onChange={(v) => setDraft((d) => ({ ...d, model: v }))}
              size="small"
              placeholder="deepseek-chat"
            />
          </Field>
        </div>
        <Field label="接口地址（OpenAI 兼容）">
          <Input
            value={draft.baseUrl}
            onChange={(v) => setDraft((d) => ({ ...d, baseUrl: v }))}
            size="small"
            placeholder="https://api.deepseek.com/v1"
          />
        </Field>
        <Field label={editingId ? 'API Key（留空表示不修改）' : 'API Key'}>
          <Input
            value={draft.apiKey}
            onChange={(v) => setDraft((d) => ({ ...d, apiKey: v }))}
            size="small"
            mode="password"
            placeholder="sk-..."
          />
        </Field>
        <div className={styles.formRow}>
          <Field label="上下文窗口">
            <Input
              value={draft.contextWindow}
              onChange={(v) => setDraft((d) => ({ ...d, contextWindow: v }))}
              size="small"
            />
          </Field>
          <Field label="输出上限">
            <Input
              value={draft.maxTokens}
              onChange={(v) => setDraft((d) => ({ ...d, maxTokens: v }))}
              size="small"
            />
          </Field>
        </div>
        {/*
          采样与轮数：留空即「不覆盖」。
          温度不默认 0.7——推理类模型（o 系列、deepseek-reasoner）
          官方要求温度为 1，强塞 0.7 会被上游拒绝。
        */}
        <div className={styles.formRow}>
          <Field label="温度（0~2，留空用默认）">
            <Input
              value={draft.temperature}
              onChange={(v) => setDraft((d) => ({ ...d, temperature: v }))}
              size="small"
              placeholder="留空用上游默认"
            />
          </Field>
          <Field label="工具调用轮数（留空用 200）">
            <Input
              value={draft.maxIterations}
              onChange={(v) => setDraft((d) => ({ ...d, maxIterations: v }))}
              size="small"
              placeholder="留空用默认 200"
            />
          </Field>
        </div>
        {/*
          思考强度：各厂商字段形态不同，因此让用户填「参数路径 + 可选值」。
          嵌套用点号分隔（如 thinking.budget_tokens）；留空则不发送。
        */}
        <div className={styles.formRow}>
          <Field label="思考强度参数名（可选）">
            <Input
              value={draft.thinkingParam}
              onChange={(v) => setDraft((d) => ({ ...d, thinkingParam: v }))}
              size="small"
              placeholder="如 reasoning_effort"
            />
          </Field>
          <Field label="可选值（逗号分隔）">
            <Input
              value={draft.thinkingValues}
              onChange={(v) => setDraft((d) => ({ ...d, thinkingValues: v }))}
              size="small"
              placeholder="如 low, medium, high"
            />
          </Field>
        </div>
        <div className={styles.formActions}>
          <Button theme="solid" type="primary" loading={busy} onClick={() => void handleSave()}>
            {editingId ? '保存修改' : '添加模型'}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** 设置项分组内的字段（标签在上、控件在下） */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
    </div>
  )
}

/* ==================== 通用 ==================== */

function GeneralSection() {
  const theme = useThemeStore((s) => s.theme)
  const setTheme = useThemeStore((s) => s.setTheme)

  /*
   * 当前缩放比例：只作为「我现在在哪一档」的读数显示。
   *
   * 必须由组件持有并主动刷新——zoomFactor 存在主进程，
   * 点击按钮后渲染层不会自动收到通知，不重新读就永远显示旧值。
   * 快捷键（Ctrl+= / Ctrl+-）绕过了这里的按钮，所以每次重新读，
   * 而不是简单地在本地 ±10。
   */
  const [zoom, setZoom] = useState(1)
  useEffect(() => {
    void getZoomFactor().then(setZoom)
  }, [])

  const applyZoom = async (delta: number) => {
    await zoomBy(delta)
    setZoom(await getZoomFactor())
  }

  const resetZoom = async () => {
    await zoomReset()
    setZoom(await getZoomFactor())
  }

  return (
    <div className={styles.section}>
      <SectionTitle title="通用" description="外观与窗口缩放" />

      <div className={styles.card}>
        <SettingRow title="主题" description="深色适合长时间编码，浅色适合明亮环境">
          <div className={styles.segmentGroup}>
            <button
              type="button"
              className={`${styles.segment} ${theme === 'dark' ? styles.segmentActive : ''}`}
              onClick={() => setTheme('dark')}
            >
              深色
            </button>
            <button
              type="button"
              className={`${styles.segment} ${theme === 'light' ? styles.segmentActive : ''}`}
              onClick={() => setTheme('light')}
            >
              浅色
            </button>
          </div>
        </SettingRow>

        <SettingRow
          title="界面缩放"
          description={`默认 100%，跟随系统显示缩放（高分屏自动放大）；快捷键 ${shortcutLabel('zoomIn')} / ${shortcutLabel('zoomOut')} / ${shortcutLabel('zoomReset')}`}
        >
          <div className={styles.inlineGroup}>
            <Button size="small" theme="borderless" onClick={() => void applyZoom(-0.1)}>
              缩小
            </Button>
            <Button size="small" theme="borderless" onClick={() => void resetZoom()}>
              重置
            </Button>
            <Button size="small" theme="borderless" onClick={() => void applyZoom(0.1)}>
              放大
            </Button>
            <span className={styles.monoValue}>{Math.round(zoom * 100)}%</span>
          </div>
        </SettingRow>
      </div>

      <div className={styles.card}>
        <SectionTitle title="快捷键" description="只读；键位对齐 VS Code 习惯" />
        <div className={styles.shortcutList}>
          {SHORTCUTS.map((def, index) => (
            <div key={`${def.action}-${def.key}-${index}`} className={styles.shortcutRow}>
              <span className={styles.shortcutDesc}>{def.description}</span>
              <kbd className={styles.kbd}>{shortcutLabel(def.action)}</kbd>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/* ==================== 编辑器 ==================== */

function EditorSection() {
  const fontSize = useEditorStore((s) => s.fontSize)
  const tabSize = useEditorStore((s) => s.tabSize)
  const wordWrap = useEditorStore((s) => s.wordWrap)
  const autoSave = useEditorStore((s) => s.autoSave)
  const setFontSize = useEditorStore((s) => s.setFontSize)
  const setTabSize = useEditorStore((s) => s.setTabSize)
  const setWordWrap = useEditorStore((s) => s.setWordWrap)
  const setAutoSave = useEditorStore((s) => s.setAutoSave)

  const sizeOptions = useMemo(() => {
    const options: Array<{ label: string; value: number }> = []
    for (let size = FONT_SIZE_MIN; size <= FONT_SIZE_MAX; size++) {
      options.push({ label: `${size}px`, value: size })
    }
    return options
  }, [])

  return (
    <div className={styles.section}>
      <SectionTitle title="编辑器" description="改动立即生效，已打开的文件无需重开" />

      <div className={styles.card}>
        <SettingRow title="字号" description="代码与行号同步缩放">
          <Select<number>
            size="small"
            value={fontSize}
            optionList={sizeOptions}
            onChange={(v) => {
              if (typeof v === 'number') setFontSize(v)
            }}
            style={{ width: 96 }}
          />
        </SettingRow>
        <SettingRow title="Tab 宽度" description="Tab 字符的显示宽度">
          <div className={styles.segmentGroup}>
            {[2, 4, 8].map((size) => (
              <button
                key={size}
                type="button"
                className={`${styles.segment} ${tabSize === size ? styles.segmentActive : ''}`}
                onClick={() => setTabSize(size)}
              >
                {size}
              </button>
            ))}
          </div>
        </SettingRow>

        <SettingRow title="自动换行" description="关闭后长行横向滚动">
          <Switch size="small" checked={wordWrap} onChange={(v) => setWordWrap(v)} />
        </SettingRow>

        <SettingRow
          title="自动保存"
          description="停止输入 0.8 秒后自动写盘；关闭则需 Ctrl+S"
        >
          <Switch size="small" checked={autoSave} onChange={(v) => setAutoSave(v)} />
        </SettingRow>
      </div>
    </div>
  )
}

/* ==================== 权限审批 ==================== */

function ApprovalSection() {
  const mode = useApprovalStore((s) => s.mode)
  const setMode = useApprovalStore((s) => s.setMode)

  return (
    <div className={styles.section}>
      <SectionTitle
        title="权限审批"
        description="决定 Agent 执行写操作与命令前是否先征求你的同意"
      />

      <div className={styles.card}>
        {APPROVAL_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`${styles.optionRow} ${mode === option.value ? styles.optionRowActive : ''}`}
            onClick={() => setMode(option.value)}
            aria-pressed={mode === option.value}
          >
            <span className={styles.optionRadio} data-checked={mode === option.value} />
            <span className={styles.optionBody}>
              <span className={styles.optionTitle}>{option.label}</span>
              <span className={styles.optionDesc}>{APPROVAL_MODE_DESC[option.value]}</span>
            </span>
          </button>
        ))}
      </div>

      {mode === 'full' && (
        <p className={styles.warning}>
          完全自动模式下 Agent 不会暂停确认。请只在信任的项目里使用，重要改动前建议先提交 Git。
        </p>
      )}
    </div>
  )
}

/* ==================== MCP ==================== */

/** 新建服务器时的默认表单 */
function emptyServer(id: number): McpServerConfig {
  return {
    id,
    name: '',
    transport: 'stdio',
    url: null,
    command: '',
    args: '[]',
    env: null,
  }
}

function McpSection() {
  const [servers, setServers] = useState<McpServerConfig[]>(() => loadMcpConfigs())
  const [editing, setEditing] = useState<McpServerConfig | null>(null)
  const [testing, setTesting] = useState(false)
  const [envText, setEnvText] = useState('')

  const persist = async (next: McpServerConfig[]) => {
    setServers(next)
    saveMcpConfigs(next)
    // 配置变了必须重置连接池，否则下次对话仍用旧连接
    await resetMcpConnections()
  }

  const startEdit = (config: McpServerConfig) => {
    setEditing({ ...config })
    setEnvText(config.env ? JSON.stringify(config.env, null, 2) : '')
  }

  const startCreate = () => {
    const nextId = servers.reduce((max, s) => Math.max(max, s.id), 0) + 1
    startEdit(emptyServer(nextId))
  }

  const remove = async (id: number) => {
    await persist(servers.filter((s) => s.id !== id))
    if (editing?.id === id) setEditing(null)
    Toast.success('已删除')
  }

  const save = async () => {
    if (!editing) return

    if (!editing.name.trim()) {
      Toast.error('请填写名称')
      return
    }
    if (editing.transport === 'stdio' && !editing.command?.trim()) {
      Toast.error('stdio 传输需要填写启动命令')
      return
    }
    if (editing.transport !== 'stdio' && !editing.url?.trim()) {
      Toast.error('HTTP 传输需要填写 URL')
      return
    }

    // env 用 JSON 编辑：结构化输入比逐行 key=value 更不容易出错，
    // 且能直接支持带空格的路径与多行证书
    let env: Record<string, string> | null = null
    if (envText.trim()) {
      try {
        const parsed = JSON.parse(envText) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('必须是对象')
        }
        env = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        )
      } catch {
        Toast.error('环境变量必须是合法的 JSON 对象')
        return
      }
    }

    const next: McpServerConfig = { ...editing, name: editing.name.trim(), env }
    const exists = servers.some((s) => s.id === next.id)
    await persist(exists ? servers.map((s) => (s.id === next.id ? next : s)) : [...servers, next])
    setEditing(null)
    Toast.success('已保存')
  }

  const test = async () => {
    if (!editing) return
    setTesting(true)
    try {
      const result = await testMcpServer(editing)
      if (result.ok) {
        Toast.success(`连接成功，发现 ${result.toolCount} 个工具`)
      } else {
        Toast.error(`连接失败：${result.error ?? '未知错误'}`)
      }
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className={styles.section}>
      <SectionTitle
        title="MCP 服务器"
        description="接入外部工具生态（文件系统、GitHub、数据库等）。配置存在本机，不上传服务端"
      />

      {!editing && (
        <div className={styles.card}>
          {servers.length === 0 && (
            <p className={styles.hint}>
              还没有配置 MCP 服务器。添加后，其工具会自动出现在 Agent 的可用工具里。
            </p>
          )}

          {servers.map((server) => (
            <div key={server.id} className={styles.mcpRow}>
              <div className={styles.mcpInfo}>
                <span className={styles.mcpName}>{server.name}</span>
                <span className={styles.mcpSub}>
                  {server.transport}
                  {server.transport === 'stdio' ? ` · ${server.command}` : ` · ${server.url}`}
                </span>
              </div>
              <div className={styles.inlineGroup}>
                <Button size="small" theme="borderless" onClick={() => startEdit(server)}>
                  编辑
                </Button>
                <Button size="small" theme="borderless" onClick={() => void remove(server.id)}>
                  删除
                </Button>
              </div>
            </div>
          ))}

          <div className={styles.cardFooter}>
            <Button
              size="small"
              theme="light"
              icon={<IconPlusStroked size="small" />}
              onClick={startCreate}
            >
              添加服务器
            </Button>
          </div>
        </div>
      )}

      {editing && (
        <div className={styles.card}>
          <SettingRow title="名称" description="仅用于在设置里识别，可任意取">
            <Input
              size="small"
              value={editing.name}
              placeholder="如 filesystem"
              onChange={(v) => setEditing({ ...editing, name: v })}
              style={{ width: 'min(220px, 100%)' }}
            />
          </SettingRow>

          <SettingRow title="传输方式" description="本地进程用 stdio，远程服务用 sse / streamable">
            <Select<McpTransport>
              size="small"
              value={editing.transport}
              optionList={[
                { label: 'stdio（本地进程）', value: 'stdio' },
                { label: 'sse（远程）', value: 'sse' },
                { label: 'streamable（远程）', value: 'streamable' },
              ]}
              onChange={(v) => {
                if (typeof v === 'string') {
                  setEditing({ ...editing, transport: v as McpTransport })
                }
              }}
              style={{ width: 'min(220px, 100%)' }}
            />
          </SettingRow>

          {editing.transport === 'stdio' ? (
            <>
              <SettingRow title="启动命令" description="如 npx / uvx / node">
                <Input
                  size="small"
                  value={editing.command ?? ''}
                  placeholder="npx"
                  onChange={(v) => setEditing({ ...editing, command: v })}
                  style={{ width: 'min(220px, 100%)' }}
                />
              </SettingRow>
              <SettingRow title="参数" description="JSON 字符串数组">
                <Input
                  size="small"
                  value={editing.args ?? '[]'}
                  placeholder='["-y", "@modelcontextprotocol/server-filesystem", "/path"]'
                  onChange={(v) => setEditing({ ...editing, args: v })}
                  style={{ width: 'min(320px, 100%)' }}
                />
              </SettingRow>
            </>
          ) : (
            <SettingRow title="服务地址" description="MCP 服务器的 HTTP 端点">
              <Input
                size="small"
                value={editing.url ?? ''}
                placeholder="https://example.com/mcp"
                onChange={(v) => setEditing({ ...editing, url: v })}
                style={{ width: 'min(320px, 100%)' }}
              />
            </SettingRow>
          )}

          <SettingRow
            title="环境变量"
            description="JSON 对象。键名以 TOKEN / SECRET / _KEY / APIKEY 结尾时，HTTP 传输会自动转成 Bearer 鉴权头"
          >
            <textarea
              className={styles.envInput}
              value={envText}
              placeholder={'{\n  "GITHUB_TOKEN": "ghp_..."\n}'}
              onChange={(e) => setEnvText(e.target.value)}
              spellCheck={false}
            />
          </SettingRow>

          <div className={styles.cardFooter}>
            <Button size="small" theme="borderless" onClick={() => void test()} loading={testing}>
              测试连接
            </Button>
            <div className={styles.footerRight}>
              <Button size="small" theme="borderless" onClick={() => setEditing(null)}>
                取消
              </Button>
              <Button size="small" theme="solid" onClick={() => void save()}>
                保存
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ==================== 技能 ==================== */

/**
 * 技能图标。
 *
 * 有图显示图，没图显示标题首字母——避免出现一片空白方块，
 * 也让「本地技能」在未关联平台图标时仍有可辨识的视觉锚点。
 */
function SkillIcon({ icon, title }: { icon?: string | null | undefined; title: string }) {
  return (
    <div className={styles.skillIcon}>
      {icon ? (
        <img src={icon} alt="" />
      ) : (
        <span className={styles.skillIconLetter}>{(title || '?').slice(0, 1)}</span>
      )}
    </div>
  )
}

/**
 * 技能分组。
 *
 * 只做三件事：列出扫描到的技能、启停、新建（写到项目的 .zhiyao/skills）。
 * 不做在线市场/版本管理——那是后续阶段，先保证「本地技能能被模型用上」。
 *
 * 启停状态存 localStorage（按技能名），因为它是「这台机器上的偏好」，
 * 与项目无关；清单本身由主进程扫描，每次进页面重新读。
 */
function SkillsSection() {
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)
  /*
   * 主进程是否带技能通道。
   *
   * 开发态下改了 electron/ 目录的代码必须重启 dev:electron，否则
   * preload 里没有 skills —— 此时页面会静默显示「还没有技能」，
   * 用户会以为扫描失败。这里显式区分「能力缺失」与「真的没有技能」。
   */
  const apiReady = isSkillsApiAvailable()
  const [skills, setSkills] = useState<SkillEntry[]>([])
  const [disabled, setDisabled] = useState<string[]>(() => loadDisabledSkills())
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newDesc, setNewDesc] = useState('')
  /** 扫描失败原因（与「没有技能」区分开） */
  const [scanError, setScanError] = useState<string | null>(null)

  /*
   * 平台技能（从后端安装）。
   *
   * 与上面「本地技能」是两条独立数据源：
   * - platform：后端市场里可安装的（运营维护）
   * - 本地：磁盘上扫描到的（项目内 .zhiyao/skills，以及早期装在应用数据目录的旧版）
   * 安装后平台技能会出现在本地列表里（source=user），因此两段会重叠，
   * 这是符合预期的——用户看到的是「市场里有什么」和「我本机有什么」。
   */
  const token = useAuthStore((s) => s.token)
  const [platformSkills, setPlatformSkills] = useState<PlatformSkill[]>([])
  const [platformLoading, setPlatformLoading] = useState(false)
  const [platformError, setPlatformError] = useState<string | null>(null)
  /** 已安装记录：name → { version, ... } */
  const [installed, setInstalled] = useState<Record<string, InstalledSkillRecord>>({})
  /** 正在安装/卸载的技能名（按钮 loading） */
  const [pendingName, setPendingName] = useState<string | null>(null)

  const refreshInstalled = async () => {
    setInstalled(await loadInstalledRecords(projectRoot ?? ''))
  }

  const refreshPlatform = async () => {
    if (!token) {
      setPlatformSkills([])
      setPlatformError(null)
      return
    }
    setPlatformLoading(true)
    setPlatformError(null)
    try {
      setPlatformSkills(await fetchPlatformSkills(token))
    } catch (err) {
      setPlatformSkills([])
      setPlatformError(err instanceof Error ? err.message : String(err))
    } finally {
      setPlatformLoading(false)
    }
  }

  useEffect(() => {
    void refreshInstalled()
    void refreshPlatform()
    // token 变化（登录/切换账号）时重新拉市场列表
    // projectRoot 变化时重新读已安装记录（记录跟着项目走）
  }, [token, projectRoot])

  const install = async (skill: PlatformSkill) => {
    if (!token) {
      Toast.error('请先登录')
      return
    }
    if (!projectRoot) {
      Toast.error('请先打开一个项目')
      return
    }
    setPendingName(skill.name)
    try {
      await installPlatformSkill(token, projectRoot, skill.name)
      Toast.success(`已安装「${skill.title}」到 .zhiyao/skills`)
      await Promise.all([refreshInstalled(), refresh()])
    } catch (err) {
      Toast.error(err instanceof Error ? err.message : '安装失败')
    } finally {
      setPendingName(null)
    }
  }

  const uninstall = async (skill: PlatformSkill) => {
    if (!projectRoot) {
      Toast.error('请先打开一个项目')
      return
    }
    setPendingName(skill.name)
    try {
      await uninstallPlatformSkill(projectRoot, skill.name)
      Toast.success(`已卸载「${skill.title}」`)
      await Promise.all([refreshInstalled(), refresh()])
    } catch (err) {
      Toast.error(err instanceof Error ? err.message : '卸载失败')
    } finally {
      setPendingName(null)
    }
  }

  const refresh = async () => {
    if (!projectRoot) {
      setSkills([])
      return
    }
    setLoading(true)
    setScanError(null)
    try {
      const api = window.desktopAPI?.skills
      if (!api) {
        setSkills([])
        setScanError('主进程未加载技能模块：请重启应用（开发态需重跑 dev:electron）')
        return
      }
      const result = await api.list({ root: projectRoot })
      if (!result.ok) {
        setSkills([])
        setScanError(result.error)
        return
      }
      setSkills(result.data)
    } catch (err) {
      setSkills([])
      setScanError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    // projectRoot 变化时需要重新扫描
  }, [projectRoot])

  const toggle = (name: string, enabled: boolean) => {
    const next = enabled ? disabled.filter((n) => n !== name) : [...disabled, name]
    setDisabled(next)
    saveDisabledSkills(next)
  }

  /** 新建技能：在项目 .zhiyao/skills/<目录名>/SKILL.md 写入模板 */
  const create = async () => {
    const name = newName.trim()
    if (!name) {
      Toast.error('请填写技能名')
      return
    }
    // 目录名做保守白名单：避免路径分隔符与空格带来的歧义
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(name)) {
      Toast.error('技能名只能包含字母、数字、- 和 _，且不能以符号开头')
      return
    }
    const fsApi = window.desktopAPI?.fs
    if (!fsApi || !projectRoot) {
      Toast.error('请在桌面端并先打开项目')
      return
    }

    const dir = `.zhiyao/skills/${name}`
    const file = `${dir}/SKILL.md`
    const desc = newDesc.trim() || `${name} 技能`
    const content = [
      '---',
      `name: ${name}`,
      `description: ${desc}`,
      '---',
      '',
      `# ${name}`,
      '',
      '<!-- 在这里写清楚：什么时候用这个技能、按什么步骤做、有哪些注意事项。',
      '     描述（description）决定模型会不会自动选中它，务必写成「做什么 + 何时用」。 -->',
      '',
      '## 适用场景',
      '',
      '## 步骤',
      '1. ',
      '',
      '## 注意事项',
      '',
    ].join('\n')

    const write = await fsApi.writeFile({ root: projectRoot, path: file, content })
    if (!write.ok) {
      Toast.error(`创建失败：${write.error}`)
      return
    }

    setCreating(false)
    setNewName('')
    setNewDesc('')
    Toast.success(`已创建 ${file}，正在打开编辑`)
    await refresh()
    // 建完直接打开编辑器：模板只是骨架，真正的步骤要用户自己写
    void useWorkspaceStore.getState().openFile(file)
  }

  return (
    <div className={styles.section}>
      <SectionTitle
        title="技能"
        description="技能是写给模型的操作手册（目录 + SKILL.md）。系统提示只带名称与描述，模型判断相关时才读全文"
      />

      {/* ---------- 平台技能（从后端安装） ---------- */}
      <div className={styles.card}>
        <div className={styles.platformHead}>
          <span className={styles.platformTitle}>平台技能</span>
          <Button size="small" theme="borderless" onClick={() => void refreshPlatform()}>
            刷新
          </Button>
        </div>

        {!token && <p className={styles.hint}>登录后可以浏览并安装平台提供的技能。</p>}
        {token && platformLoading && <p className={styles.hint}>正在加载…</p>}
        {token && !platformLoading && platformError && (
          <p className={styles.hint}>加载失败：{platformError}</p>
        )}
        {token && !platformLoading && !platformError && platformSkills.length === 0 && (
          <p className={styles.hint}>
            平台还没有上架技能。运营在管理端「技能管理」里新增并上架后会出现在这里。
          </p>
        )}

        {token && !platformLoading && !platformError && platformSkills.length > 0 && (
          <div className={styles.skillGrid}>
            {platformSkills.map((skill) => {
              const local = installed[skill.name]
              const hasUpdate = local ? isNewerVersion(skill.version, local.version) : false
              return (
                <div key={skill.id} className={styles.skillCard}>
                  <SkillIcon icon={skill.icon} title={skill.title || skill.name} />
                  <div className={styles.skillBody}>
                    <div className={styles.skillTitleRow}>
                      <span className={styles.skillTitle} title={skill.title}>
                        {skill.title}
                      </span>
                      {hasUpdate && (
                        <Tag size="small" color="orange">
                          有更新
                        </Tag>
                      )}
                    </div>
                    <span className={styles.skillDesc} title={skill.description}>
                      {skill.description || '（无描述）'}
                    </span>
                  </div>
                  <div className={styles.skillActions}>
                    {local ? (
                      <>
                        <Button
                          size="small"
                          theme="borderless"
                          loading={pendingName === skill.name}
                          onClick={() => void install(skill)}
                        >
                          {hasUpdate ? '更新' : '重装'}
                        </Button>
                        <Button
                          size="small"
                          theme="borderless"
                          type="danger"
                          loading={pendingName === skill.name}
                          onClick={() => void uninstall(skill)}
                        >
                          卸载
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="small"
                        theme="light"
                        icon={<IconPlusStroked size="small" />}
                        loading={pendingName === skill.name}
                        onClick={() => void install(skill)}
                      >
                        安装
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {!projectRoot && (
        <p className={styles.hint}>先打开一个项目，才能扫描与新建技能。</p>
      )}

      {projectRoot && !apiReady && (
        <p className={styles.hint}>
          主进程未加载技能模块。开发态下改了 electron/ 目录的代码需要重启
          dev:electron（渲染层热更新不会重载主进程）。
        </p>
      )}

      {projectRoot && (
        <div className={styles.card}>
          {loading && <p className={styles.hint}>正在扫描技能…</p>}

          {!loading && scanError && (
            <p className={styles.hint}>扫描失败：{scanError}</p>
          )}

          {!loading && !scanError && skills.length === 0 && (
            <p className={styles.hint}>
              还没有技能。技能目录是项目的 <code>.zhiyao/skills/&lt;名字&gt;/SKILL.md</code>，
              可以从上面的平台技能市场安装，或点下方「新建技能」。
            </p>
          )}

          {!loading && skills.length > 0 && (
            <div className={styles.skillGrid}>
              {skills.map((skill) => {
                // 本地技能没有图标字段，按 name 关联平台技能取图标
                const platform = platformSkills.find((p) => p.name === skill.name)
                return (
                  <div key={skill.id} className={styles.skillCard}>
                    <SkillIcon icon={platform?.icon} title={skill.name} />
                    <div className={styles.skillBody}>
                      <div className={styles.skillTitleRow}>
                        <span className={styles.skillTitle} title={skill.name}>
                          {skill.name}
                        </span>
                        <Tag
                          size="small"
                          color={skill.source === 'project' ? undefined : 'grey'}
                        >
                          {skill.source === 'project' ? '项目级' : '旧版'}
                        </Tag>
                        {/*
                          依赖与授权标签：技能是别人写的，用户需要提前知道
                          「还得装什么」以及「是不是商业授权」，而不是等到
                          使用时撞上 command not found 或误以为可以商用。
                        */}
                        {skill.bins && skill.bins.length > 0 && (
                          <Tag size="small" color="orange">
                            需要 {skill.bins.slice(0, 2).join('、')}
                            {skill.bins.length > 2 ? ` +${skill.bins.length - 2}` : ''}
                          </Tag>
                        )}
                        {skill.license && (
                          <Tag size="small" color="grey">
                            有授权声明
                          </Tag>
                        )}
                      </div>
                      <span className={styles.skillDesc} title={skill.description}>
                        {skill.description || '（无描述）'}
                        {skill.compatibility ? ` · 环境要求：${skill.compatibility}` : ''}
                      </span>
                    </div>
                    <div className={styles.skillActions}>
                      <Button
                        size="small"
                        theme="borderless"
                        // 旧版技能装在 userData 下，不在项目根内，编辑器打不开
                        // （会被 resolveInRoot 拒绝）。从平台重新安装一次即可迁到项目内。
                        disabled={skill.source !== 'project'}
                        title={
                          skill.source === 'project'
                            ? '在编辑器中打开 SKILL.md'
                            : '这是早期版本装在应用数据目录的技能，从平台重新安装即可迁到项目内'
                        }
                        onClick={() => {
                          // id 形如 `project:<目录名>`，目录名就是技能所在文件夹
                          const dirName = skill.id.slice('project:'.length)
                          void useWorkspaceStore
                            .getState()
                            .openFile(`.zhiyao/skills/${dirName}/SKILL.md`)
                        }}
                      >
                        编辑
                      </Button>
                      <Switch
                        size="small"
                        checked={!disabled.includes(skill.name)}
                        onChange={(checked) => toggle(skill.name, checked)}
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className={styles.cardFooter}>
            <Button size="small" theme="borderless" onClick={() => void refresh()}>
              重新扫描
            </Button>
            <div className={styles.footerRight}>
              <Button
                size="small"
                theme="light"
                icon={<IconPlusStroked size="small" />}
                onClick={() => setCreating(true)}
              >
                新建技能
              </Button>
            </div>
          </div>
        </div>
      )}

      {creating && (
        <div className={styles.card}>
          <SettingRow title="技能名" description="同时作为目录名，建议用英文小写加连字符">
            <Input
              size="small"
              value={newName}
              placeholder="如 api-review"
              onChange={setNewName}
              style={{ width: 'min(220px, 100%)' }}
            />
          </SettingRow>
          <SettingRow
            title="描述"
            description="决定模型会不会自动选中它。写清「做什么 + 什么场景用」，如「审查 REST 接口设计，用户要求 review API 时使用」"
          >
            <Input
              size="small"
              value={newDesc}
              placeholder="如 审查 REST 接口设计，用户要求 review API 时使用"
              onChange={setNewDesc}
              style={{ width: 'min(320px, 100%)' }}
            />
          </SettingRow>
          <div className={styles.cardFooter}>
            <div className={styles.footerRight}>
              <Button size="small" theme="borderless" onClick={() => setCreating(false)}>
                取消
              </Button>
              <Button size="small" theme="solid" onClick={() => void create()}>
                创建
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ==================== 关于 ==================== */

/* ==================== 规则与记忆 ==================== */

const SCOPE_LABELS: Record<MemoryScope, string> = {
  rule: '硬性规则',
  user: '用户偏好',
  project: '项目规则',
}

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preference: '偏好',
  fact: '事实',
  habit: '习惯',
  rule: '规则',
  note: '备注',
}

/**
 * 记忆表单：新建与编辑共用。
 *
 * 传 initial 即为编辑模式：回填原值，保存走 PATCH；否则为新建。
 * 两个模式共用一份实现，避免「新建能改作用域、编辑却不能」这类不一致。
 */
function MemoryForm({
  initial,
  onDone,
  projectRoot,
}: {
  initial?: MemoryItem | null
  onDone: () => void
  projectRoot: string | null
}) {
  const token = useAuthStore((s) => s.token)
  const [scope, setScope] = useState<MemoryScope>(initial?.scope ?? 'user')
  const [category, setCategory] = useState<MemoryCategory>(initial?.category ?? 'preference')
  const [content, setContent] = useState(initial?.content ?? '')
  const [saving, setSaving] = useState(false)

  const isEdit = Boolean(initial)

  const save = async () => {
    if (!token) return
    if (!content.trim()) {
      Toast.warning('内容不能为空')
      return
    }
    if (scope === 'project' && !projectRoot && !initial?.project_path) {
      Toast.warning('项目级记忆需要先打开一个项目')
      return
    }
    setSaving(true)
    try {
      if (initial) {
        await updateMemory(token, initial.id, {
          scope,
          category,
          content: content.trim(),
          // 从 user/rule 切到 project 时补路径；反之清空，避免残留脏路径
          project_path:
            scope === 'project' ? (initial.project_path ?? projectRoot) : null,
        })
        Toast.success('已保存')
      } else {
        await createMemory(token, {
          scope,
          category,
          content: content.trim(),
          ...(scope === 'project' && projectRoot ? { project_path: projectRoot } : {}),
        })
        Toast.success('已添加')
      }
      onDone()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={styles.card}>
      <div className={styles.memoryFormRow}>
        {/* 用原生 select：Semi Select 的泛型推导在联合字面量类型下会爆栈 */}
        <select
          className={styles.memorySelect}
          value={scope}
          onChange={(e) => setScope(e.target.value as MemoryScope)}
        >
          {(Object.keys(SCOPE_LABELS) as MemoryScope[]).map((value) => (
            <option key={value} value={value}>
              {SCOPE_LABELS[value]}
            </option>
          ))}
        </select>
        <select
          className={styles.memorySelect}
          value={category}
          onChange={(e) => setCategory(e.target.value as MemoryCategory)}
        >
          {(Object.keys(CATEGORY_LABELS) as MemoryCategory[]).map((value) => (
            <option key={value} value={value}>
              {CATEGORY_LABELS[value]}
            </option>
          ))}
        </select>
      </div>
      <Input
        value={content}
        onChange={setContent}
        placeholder="如：以后都用 TypeScript，不要用 class 组件"
      />
      <div className={styles.memoryFormActions}>
        <Button size="small" theme="borderless" onClick={onDone}>
          取消
        </Button>
        <Button size="small" theme="solid" type="primary" loading={saving} onClick={() => void save()}>
          {isEdit ? '保存' : '添加'}
        </Button>
      </div>
    </div>
  )
}

function MemorySection() {
  const token = useAuthStore((s) => s.token)
  const projectRoot = useWorkspaceStore((s) => s.projectRoot)

  const [items, setItems] = useState<MemoryItem[]>([])
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  /** 正在编辑的记忆；null 表示没有编辑中的条目 */
  const [editingId, setEditingId] = useState<number | null>(null)

  const load = async () => {
    if (!token) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      setItems(await fetchMemories(token))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载记忆失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // 仅在挂载时加载一次；增删改后手动 load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])

  const toggle = async (item: MemoryItem) => {
    if (!token) return
    try {
      await updateMemory(token, item.id, { enabled: !item.enabled })
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  const remove = async (item: MemoryItem) => {
    if (!token) return
    try {
      await deleteMemory(token, item.id)
      Toast.success('已删除')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '删除失败')
    }
  }

  return (
    <div className={styles.section}>
      <SectionTitle
        title="规则与记忆"
        description="AI 会记住你的偏好与项目规则，每次对话自动生效。也可以直接说「记住：……」让 AI 自己写入。"
      />

      {creating ? (
        <MemoryForm onDone={() => { setCreating(false); void load() }} projectRoot={projectRoot} />
      ) : (
        <div className={styles.memoryToolbar}>
          <Button size="small" theme="solid" type="primary" onClick={() => setCreating(true)}>
            新增记忆
          </Button>
        </div>
      )}

      {loading ? (
        <div className={styles.memoryEmpty}>加载中…</div>
      ) : items.length === 0 ? (
        <div className={styles.memoryEmpty}>
          还没有记忆条目。AI 会在你表达偏好时自动记录，也可以点上方「新增记忆」手动添加。
        </div>
      ) : (
        <div className={styles.memoryList}>
          {items.map((item) =>
            editingId === item.id ? (
              // 编辑态：就地展开表单，避免另开弹窗打断上下文
              <MemoryForm
                key={item.id}
                initial={item}
                projectRoot={projectRoot}
                onDone={() => {
                  setEditingId(null)
                  void load()
                }}
              />
            ) : (
              <div
                key={item.id}
                className={`${styles.memoryItem} ${item.enabled ? '' : styles.memoryItemOff}`}
              >
                <div className={styles.memoryItemHead}>
                  <Tag size="small" color={item.scope === 'rule' ? 'red' : item.scope === 'project' ? 'green' : 'blue'}>
                    {SCOPE_LABELS[item.scope]}
                  </Tag>
                  <Tag size="small" color="grey">
                    {CATEGORY_LABELS[item.category]}
                  </Tag>
                  {item.source === 'ai' && (
                    <Tag size="small" color="purple">
                      AI 写入
                    </Tag>
                  )}
                  <span className={styles.memoryWeight}>权重 {item.weight}</span>
                </div>
                <p className={styles.memoryContent}>{item.content}</p>
                {item.project_path && (
                  <p className={styles.memoryPath}>{item.project_path}</p>
                )}
                <div className={styles.memoryActions}>
                  <Button size="small" theme="borderless" onClick={() => setEditingId(item.id)}>
                    编辑
                  </Button>
                  <Button size="small" theme="borderless" onClick={() => void toggle(item)}>
                    {item.enabled ? '禁用' : '启用'}
                  </Button>
                  <Button size="small" theme="borderless" type="danger" onClick={() => void remove(item)}>
                    删除
                  </Button>
                </div>
              </div>
            ),
          )}
        </div>
      )}
    </div>
  )
}

function AboutSection() {
  const appInfo = useMemo(() => window.desktopAPI?.getAppInfo(), [])

  return (
    <div className={styles.section}>
      <SectionTitle title="关于" description="Zhiyao Code —— AI 驱动的桌面开发工作台" />

      <div className={styles.card}>
        <SettingRow title="版本">
          <span className={styles.monoValue}>{appInfo?.version ?? '开发版'}</span>
        </SettingRow>
        <SettingRow title="平台">
          <span className={styles.monoValue}>{appInfo?.platform ?? navigator.platform}</span>
        </SettingRow>
        <SettingRow title="运行模式">
          <span className={styles.monoValue}>
            {window.desktopAPI ? 'Electron 桌面模式' : '浏览器调试模式'}
          </span>
        </SettingRow>
      </div>

      <div className={styles.card}>
        <div className={styles.aboutBlock}>
          <IconCreditCardStroked size="small" />
          <Typography.Text type="secondary" size="small">
            可私有化部署的团队级 AI 编程平台。所有代码与对话数据可留在你自己的服务器。
          </Typography.Text>
        </div>
      </div>
    </div>
  )
}
