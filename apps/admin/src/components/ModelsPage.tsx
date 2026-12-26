/**
 * 模型与 Key 管理页。
 *
 * 结构：
 * - 左侧：模型列表（可新增 / 设为默认 / 删除）
 * - 右侧：选中模型的 Key 池（新增 / 删除 / 解除熔断）
 *
 * 安全提示：Key 明文只在新增时提交一次，之后只能看到末 4 位。
 */

import { useCallback, useEffect, useState } from 'react'

import { EmptyBlock, LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  addKey,
  createModel,
  deleteKey,
  deleteModel,
  fetchKeys,
  fetchModels,
  resetKeyCooldown,
  updateModel,
  type AdminKey,
  type AdminModel,
} from '@/lib/apiClient'
import {
  Button,
  Input,
  Modal,
  Popconfirm,
  Select,
  Table,
  Tag,
  Toast,
  Typography,
} from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './ModelsPage.module.css'

const PROTOCOL_OPTIONS = [
  { label: 'openai', value: 'openai' },
  { label: 'anthropic', value: 'anthropic' },
  { label: 'google', value: 'google' },
]

/**
 * 把「逗号分隔的可选值」拆成数组。
 *
 * 中英文逗号都支持：用户复制文档时经常带中文逗号。
 * 空项直接丢弃，重复项由后端 normalize_thinking_values 再去重。
 */
function splitValues(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 模型数值字段（字符串输入态） */
interface ModelNumberInput {
  contextWindow: string
  maxTokens: string
  temperature: string
  creditMultiplier: string
  maxIterations: string
}

/**
 * 统一解析并校验模型的数值字段。
 *
 * 新增与编辑共用一份规则：两处各写一遍必然漂移
 * （之前新增表单根本没有这几项，就是因为规则只写在编辑里）。
 * 约束与后端 schema 对齐：context_window ≥1、max_tokens 1~200000、
 * temperature 0~2、倍率 0~100、轮数 1~1000。
 */
function parseModelNumbers(
  input: ModelNumberInput,
):
  | {
      contextWindow: number
      maxTokens: number
      temperature: number
      creditMultiplier: number
      maxIterations: number
    }
  | { error: string } {
  const contextWindow = Number(input.contextWindow)
  if (!Number.isInteger(contextWindow) || contextWindow < 1) {
    return { error: '上下文窗口必须是正整数' }
  }
  const maxTokens = Number(input.maxTokens)
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 200_000) {
    return { error: '输出上限必须是 1~200000 的整数' }
  }
  const temperature = Number(input.temperature)
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    return { error: '温度必须在 0~2 之间' }
  }
  const creditMultiplier = Number(input.creditMultiplier)
  if (!Number.isFinite(creditMultiplier) || creditMultiplier < 0 || creditMultiplier > 100) {
    return { error: '倍率必须在 0~100 之间（1.0 为标准速度）' }
  }
  const maxIterations = Number(input.maxIterations)
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 1000) {
    return { error: '工具调用轮数必须是 1~1000 的整数' }
  }
  return { contextWindow, maxTokens, temperature, creditMultiplier, maxIterations }
}

export function ModelsPage() {
  const token = useAuthStore((s) => s.token)

  const [models, setModels] = useState<AdminModel[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [keys, setKeys] = useState<AdminKey[]>([])
  const [loadingModels, setLoadingModels] = useState(true)
  const [loadingKeys, setLoadingKeys] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [keyOpen, setKeyOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  /*
   * 新增模型表单。
   *
   * 数值字段同样用字符串承载输入态（理由见下方 editForm 注释），
   * 提交时统一转换校验。与编辑表单保持同构，避免两套规则不一致。
   */
  const [form, setForm] = useState({
    name: '',
    provider: 'deepseek',
    protocol: 'openai',
    model_name: 'deepseek-chat',
    base_url: 'https://api.deepseek.com/v1',
    contextWindow: '128000',
    maxTokens: '8192',
    temperature: '0.7',
    creditMultiplier: '1',
    maxIterations: '200',
    // 思考强度：参数路径 + 逗号分隔的可选值，留空表示不配置
    thinkingParam: '',
    thinkingValues: '',
  })

  // 编辑模型（复用同一套字段，含服务地址）
  const [editOpen, setEditOpen] = useState(false)
  const [editId, setEditId] = useState<number | null>(null)
  /*
   * 数值字段用字符串承载输入态：用户输入过程中可能处于 "12." 这类
   * 中间状态，绑 number 会被 Input 反复格式化导致无法输入小数点。
   * 提交时统一 Number() 转换并校验。
   */
  const [editForm, setEditForm] = useState({
    name: '',
    provider: '',
    protocol: 'openai',
    model_name: '',
    base_url: '',
    contextWindow: '',
    maxTokens: '',
    temperature: '',
    creditMultiplier: '',
    maxIterations: '',
    thinkingParam: '',
    thinkingValues: '',
  })

  // 新增 Key 表单
  const [keyValue, setKeyValue] = useState('')
  const [keyWeight, setKeyWeight] = useState('100')

  const selected = models.find((m) => m.id === selectedId) ?? null

  const loadModels = useCallback(async () => {
    if (!token) return
    setLoadingModels(true)
    try {
      const items = await fetchModels(token)
      setModels(items)
      setSelectedId((prev) => prev ?? items[0]?.id ?? null)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载模型失败')
    } finally {
      setLoadingModels(false)
    }
  }, [token])

  const loadKeys = useCallback(
    async (modelId: number | null) => {
      if (!token || !modelId) {
        setKeys([])
        return
      }
      setLoadingKeys(true)
      try {
        setKeys(await fetchKeys(token, modelId))
      } catch (err) {
        Toast.error(err instanceof ApiError ? err.message : '加载 Key 失败')
      } finally {
        setLoadingKeys(false)
      }
    },
    [token],
  )

  useEffect(() => {
    void loadModels()
  }, [loadModels])

  useEffect(() => {
    void loadKeys(selectedId)
  }, [selectedId, loadKeys])

  const handleCreateModel = async () => {
    if (!token) return
    if (!form.name.trim() || !form.model_name.trim() || !form.base_url.trim()) {
      Toast.warning('请填写模型名称、模型标识与服务地址')
      return
    }
    const nums = parseModelNumbers(form)
    if ('error' in nums) {
      Toast.warning(nums.error)
      return
    }

    setBusy(true)
    try {
      const created = await createModel(token, {
        name: form.name.trim(),
        provider: form.provider.trim(),
        protocol: form.protocol,
        model_name: form.model_name.trim(),
        base_url: form.base_url.trim(),
        context_window: nums.contextWindow,
        max_tokens: nums.maxTokens,
        temperature: nums.temperature,
        credit_multiplier: nums.creditMultiplier,
        max_iterations: nums.maxIterations,
        thinking_param: form.thinkingParam.trim() || null,
        thinking_values: splitValues(form.thinkingValues),
      })
      Toast.success(`已创建模型：${created.name}`)
      setCreateOpen(false)
      setForm({
        name: '',
        provider: 'deepseek',
        protocol: 'openai',
        model_name: 'deepseek-chat',
        base_url: 'https://api.deepseek.com/v1',
        contextWindow: '128000',
        maxTokens: '8192',
        temperature: '0.7',
        creditMultiplier: '1',
        maxIterations: '200',
        thinkingParam: '',
        thinkingValues: '',
      })
      await loadModels()
      setSelectedId(created.id)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  const handleAddKey = async () => {
    if (!token || !selectedId) return
    if (keyValue.trim().length < 8) {
      Toast.warning('API Key 长度不足，请检查是否复制完整')
      return
    }
    setBusy(true)
    try {
      const weight = Number(keyWeight) || 100
      await addKey(token, selectedId, { api_key: keyValue.trim(), weight })
      Toast.success('Key 已加密保存')
      setKeyOpen(false)
      setKeyValue('')
      setKeyWeight('100')
      await loadKeys(selectedId)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '添加失败')
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteKey = async (keyId: number) => {
    if (!token) return
    try {
      await deleteKey(token, keyId)
      Toast.success('已删除')
      await loadKeys(selectedId)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '删除失败')
    }
  }

  const handleResetCooldown = async (keyId: number) => {
    if (!token) return
    try {
      await resetKeyCooldown(token, keyId)
      Toast.success('已解除熔断')
      await loadKeys(selectedId)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  const handleSetDefault = async (modelId: number) => {
    if (!token) return
    try {
      await updateModel(token, modelId, { is_default: true })
      Toast.success('已设为默认模型')
      await loadModels()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  /** 打开编辑弹窗，回填当前值 */
  const openEdit = (model: AdminModel) => {
    setEditId(model.id)
    setEditForm({
      name: model.name,
      provider: model.provider,
      protocol: model.protocol,
      model_name: model.model_name,
      base_url: model.base_url,
      contextWindow: String(model.context_window ?? ''),
      maxTokens: String(model.max_tokens ?? ''),
      temperature: String(model.temperature ?? ''),
      // 接口返回的是 1.0 口径（后端已 /100），直接展示
      creditMultiplier: String(model.credit_multiplier ?? ''),
      maxIterations: String(model.max_iterations ?? 200),
      thinkingParam: model.thinking_param ?? '',
      thinkingValues: (model.thinking_values ?? []).join(', '),
    })
    setEditOpen(true)
  }

  /** 保存模型修改（含服务地址与计费参数） */
  const handleUpdateModel = async () => {
    if (!token || !editId) return
    if (!editForm.name.trim() || !editForm.model_name.trim() || !editForm.base_url.trim()) {
      Toast.warning('模型名称、模型标识与服务地址不能为空')
      return
    }

    /*
     * 数值校验：与后端 schema 的约束保持一致（规则见 parseModelNumbers）。
     * 新增与编辑共用，避免两处漂移。
     */
    const nums = parseModelNumbers(editForm)
    if ('error' in nums) {
      Toast.warning(nums.error)
      return
    }

    setBusy(true)
    try {
      await updateModel(token, editId, {
        name: editForm.name.trim(),
        provider: editForm.provider.trim(),
        protocol: editForm.protocol,
        model_name: editForm.model_name.trim(),
        base_url: editForm.base_url.trim(),
        context_window: nums.contextWindow,
        max_tokens: nums.maxTokens,
        temperature: nums.temperature,
        credit_multiplier: nums.creditMultiplier,
        max_iterations: nums.maxIterations,
        thinking_param: editForm.thinkingParam.trim() || null,
        thinking_values: splitValues(editForm.thinkingValues),
      })
      Toast.success('模型已更新')
      setEditOpen(false)
      await loadModels()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteModel = async (modelId: number) => {
    if (!token) return
    try {
      await deleteModel(token, modelId)
      Toast.success('模型已删除')
      if (selectedId === modelId) setSelectedId(null)
      await loadModels()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '删除失败')
    }
  }

  const modelColumns = [
    {
      title: '模型',
      dataIndex: 'name',
      render: (name: string, record: AdminModel) => (
        <div className={styles.modelCell}>
          <span className={styles.modelName}>{name}</span>
          <span className={styles.modelMeta}>
            {record.provider} · {record.model_name}
          </span>
        </div>
      ),
    },
    {
      title: '归属',
      dataIndex: 'owned',
      width: 100,
      render: (owned: boolean | undefined) => (
        <Tag size="small" color={owned === false ? 'grey' : 'light-blue'}>
          {owned === false ? '平台池' : '自有'}
        </Tag>
      ),
    },
    {
      title: '状态',
      dataIndex: 'is_default',
      width: 90,
      render: (isDefault: boolean, record: AdminModel) => (
        <div className={styles.tagGroup}>
          {isDefault && <Tag color="indigo" size="small">默认</Tag>}
          {record.status !== 'active' && <Tag color="grey" size="small">已停用</Tag>}
        </div>
      ),
    },
    {
      title: '操作',
      width: 200,
      render: (_: unknown, record: AdminModel) => {
        // 平台池模型只读：不能改名/删除，但可以挂自己的 Key（切 BYOK 省钱）
        const readOnly = record.owned === false
        if (readOnly) {
          return (
            <Typography.Text type="tertiary" size="small">
              由平台维护，可在右侧添加自己的 Key
            </Typography.Text>
          )
        }
        return (
          <div className={styles.rowActions}>
            <Button
              size="small"
              theme="borderless"
              onClick={(e) => {
                e.stopPropagation()
                openEdit(record)
              }}
            >
              编辑
            </Button>
            {!record.is_default && (
              <Button
                size="small"
                theme="borderless"
                onClick={(e) => {
                  e.stopPropagation()
                  void handleSetDefault(record.id)
                }}
              >
                设为默认
              </Button>
          )}
          <Popconfirm
            title="删除该模型？"
            content="该模型下的所有 API Key 将一并删除，不可恢复。"
            onConfirm={() => void handleDeleteModel(record.id)}
          >
            <Button
              size="small"
              theme="borderless"
              type="danger"
              onClick={(e) => e.stopPropagation()}
            >
              删除
            </Button>
          </Popconfirm>
        </div>
        )
      },
    },
  ]

  const keyColumns = [
    {
      title: 'Key',
      dataIndex: 'key_hint',
      render: (hint: string) => <span className={styles.mono}>••••••••{hint}</span>,
    },
    {
      title: '权重',
      dataIndex: 'weight',
      width: 70,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 90,
      render: (status: string, record: AdminKey) =>
        record.fail_count > 0 ? (
          <Tag color="orange" size="small">异常 {record.fail_count}</Tag>
        ) : (
          <Tag color="green" size="small">{status === 'active' ? '正常' : status}</Tag>
        ),
    },
    {
      title: '操作',
      width: 150,
      render: (_: unknown, record: AdminKey) => (
        <div className={styles.rowActions}>
          <Button size="small" theme="borderless" onClick={() => void handleResetCooldown(record.id)}>
            解除熔断
          </Button>
          <Popconfirm title="删除该 Key？" onConfirm={() => void handleDeleteKey(record.id)}>
            <Button size="small" theme="borderless" type="danger">
              删除
            </Button>
          </Popconfirm>
        </div>
      ),
    },
  ]

  return (
    <Page>
      <PageHeader title="模型配置" description="管理可用的 AI 模型与其 API Key" />

      <div className={styles.main}>
        {/* 模型列表 */}
        <SectionCard
          title="模型配置"
          extra={
            <Button theme="solid" type="primary" size="small" onClick={() => setCreateOpen(true)}>
              新增模型
            </Button>
          }
          flush
        >
          {loadingModels ? (
            <LoadingBlock />
          ) : models.length === 0 ? (
            <EmptyBlock title="还没有模型" description="点击右上角新增一个模型" />
          ) : (
            <Table
              columns={modelColumns}
              dataSource={models}
              rowKey="id"
              pagination={false}
              size="small"
              onRow={(record) => ({
                onClick: () => {
                  if (record) setSelectedId(record.id)
                },
                style: {
                  cursor: 'pointer',
                  background: record?.id === selectedId ? 'var(--brand-subtle)' : undefined,
                },
              })}
            />
          )}
        </SectionCard>

        {/* Key 池 */}
        <SectionCard
          title="API Key 池"
          extra={
            <Button
              theme="solid"
              type="primary"
              size="small"
              disabled={!selected}
              onClick={() => setKeyOpen(true)}
            >
              添加 Key
            </Button>
          }
          flush
        >
          <div className={styles.keyPanelSub}>
            {selected ? `${selected.name} · ${selected.base_url}` : '请先选择一个模型'}
          </div>

          {!selected ? (
            <EmptyBlock title="未选择模型" description="在左侧选择一个模型查看它的 Key" />
          ) : loadingKeys ? (
            <LoadingBlock />
          ) : keys.length === 0 ? (
            <EmptyBlock
              title="该模型还没有 API Key"
              description="添加后即可在桌面端使用该模型对话"
            />
          ) : (
            <Table
              columns={keyColumns}
              dataSource={keys}
              rowKey="id"
              pagination={false}
              size="small"
            />
          )}
        </SectionCard>
      </div>

      {/* 新增模型 */}
      <Modal
        title="新增模型"
        visible={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void handleCreateModel()}
        confirmLoading={busy}
        okText="创建"
        cancelText="取消"
      >
        <div className={styles.form}>
          <Field label="展示名称">
            <Input
              value={form.name}
              onChange={(v) => setForm({ ...form, name: v })}
              placeholder="如 DeepSeek Chat"
            />
          </Field>
          <Field label="Provider">
            <Input
              value={form.provider}
              onChange={(v) => setForm({ ...form, provider: v })}
              placeholder="deepseek / openai / anthropic"
            />
          </Field>
          <Field label="协议">
            <Select
              value={form.protocol}
              optionList={PROTOCOL_OPTIONS}
              onChange={(v) => setForm({ ...form, protocol: String(v) })}
              style={{ width: '100%' }}
            />
          </Field>
          <Field label="模型标识">
            <Input
              value={form.model_name}
              onChange={(v) => setForm({ ...form, model_name: v })}
              placeholder="如 deepseek-chat"
            />
          </Field>
          <Field label="服务地址">
            <Input
              value={form.base_url}
              onChange={(v) => setForm({ ...form, base_url: v })}
              placeholder="https://api.deepseek.com/v1"
            />
          </Field>

          {/*
            上下文与计费：新增时就允许填写，与编辑表单保持一致。
            之前只有编辑弹窗有这几项，导致新建的模型必须创建完再编辑一次
            才能配好上下文窗口——多一步且容易漏。
          */}
          <div className={styles.fieldDivider}>上下文与计费</div>

          <Field label="上下文窗口（Token）">
            <Input
              value={form.contextWindow}
              onChange={(v) => setForm({ ...form, contextWindow: v })}
              placeholder="如 128000"
            />
          </Field>
          <Field label="输出上限（Token）">
            <Input
              value={form.maxTokens}
              onChange={(v) => setForm({ ...form, maxTokens: v })}
              placeholder="如 8192"
            />
          </Field>
          <Field label="温度">
            <Input
              value={form.temperature}
              onChange={(v) => setForm({ ...form, temperature: v })}
              placeholder="0 ~ 2，如 0.7"
            />
          </Field>
          <Field label="积分消耗倍率">
            <Input
              value={form.creditMultiplier}
              onChange={(v) => setForm({ ...form, creditMultiplier: v })}
              placeholder="1.0 = 标准速度，0.5 = 半速"
            />
          </Field>
          <Field label="工具调用轮数">
            <Input
              value={form.maxIterations}
              onChange={(v) => setForm({ ...form, maxIterations: v })}
              placeholder="1 ~ 1000，默认 200"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            单次提问里 Agent 最多循环调用模型多少次。复杂重构任务可调高，
            简单问答可调低以更快止损。默认 200。
          </Typography.Text>

          <div className={styles.fieldDivider}>思考强度（可选）</div>

          <Field label="参数名">
            <Input
              value={form.thinkingParam}
              onChange={(v) => setForm({ ...form, thinkingParam: v })}
              placeholder="如 reasoning_effort"
            />
          </Field>
          <Field label="可选值（逗号分隔）">
            <Input
              value={form.thinkingValues}
              onChange={(v) => setForm({ ...form, thinkingValues: v })}
              placeholder="如 low, medium, high"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            各厂商字段不同：OpenAI 用 reasoning_effort，Qwen 用 enable_thinking，
            Anthropic 用 thinking.budget_tokens，Gemini 用
            generationConfig.thinkingConfig.thinkingBudget。嵌套用点号分隔，
            留空则不发送该参数。
          </Typography.Text>
        </div>
      </Modal>

      {/* 编辑模型（含服务地址） */}
      <Modal
        title="编辑模型"
        visible={editOpen}
        onCancel={() => setEditOpen(false)}
        onOk={() => void handleUpdateModel()}
        confirmLoading={busy}
        okText="保存"
        cancelText="取消"
      >
        <div className={styles.form}>
          <Field label="展示名称">
            <Input
              value={editForm.name}
              onChange={(v) => setEditForm({ ...editForm, name: v })}
              placeholder="如 DeepSeek Chat"
            />
          </Field>
          <Field label="Provider">
            <Input
              value={editForm.provider}
              onChange={(v) => setEditForm({ ...editForm, provider: v })}
              placeholder="deepseek / openai / anthropic"
            />
          </Field>
          <Field label="协议">
            <Select
              value={editForm.protocol}
              optionList={PROTOCOL_OPTIONS}
              onChange={(v) => setEditForm({ ...editForm, protocol: String(v) })}
              style={{ width: '100%' }}
            />
          </Field>
          <Field label="模型标识">
            <Input
              value={editForm.model_name}
              onChange={(v) => setEditForm({ ...editForm, model_name: v })}
              placeholder="如 deepseek-chat"
            />
          </Field>
          <Field label="服务地址">
            <Input
              value={editForm.base_url}
              onChange={(v) => setEditForm({ ...editForm, base_url: v })}
              placeholder="https://api.deepseek.com/v1"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            如使用第三方中转服务，在此填写其 OpenAI 兼容地址，通常以 /v1 结尾。
          </Typography.Text>

          {/*
            计费与上下文参数：这几项直接决定用户扣多少积分、能塞多少上下文，
            后台必须可改——否则模型换规格时只能改库。
          */}
          <div className={styles.fieldDivider}>上下文与计费</div>

          <Field label="上下文窗口（Token）">
            <Input
              value={editForm.contextWindow}
              onChange={(v) => setEditForm({ ...editForm, contextWindow: v })}
              placeholder="如 128000"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            模型的输入容量，抄官方规格（GPT-4o=128k、Claude=200k）。前端据此显示占用率。
          </Typography.Text>

          <Field label="输出上限（Token）">
            <Input
              value={editForm.maxTokens}
              onChange={(v) => setEditForm({ ...editForm, maxTokens: v })}
              placeholder="如 8192"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            单次生成的最大 token 数，后端据此 cap 请求，防止超限报错。
          </Typography.Text>

          <Field label="温度">
            <Input
              value={editForm.temperature}
              onChange={(v) => setEditForm({ ...editForm, temperature: v })}
              placeholder="0 ~ 2，如 0.7"
            />
          </Field>

          <Field label="积分消耗倍率">
            <Input
              value={editForm.creditMultiplier}
              onChange={(v) => setEditForm({ ...editForm, creditMultiplier: v })}
              placeholder="1.0 = 标准速度，0.5 = 半速，2.0 = 双倍"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            按 token 计费时乘以该倍率：0.5 更省钱，2.0 双倍消耗。1 积分 = 1000 token（倍率 1.0）。
          </Typography.Text>

          <Field label="工具调用轮数">
            <Input
              value={editForm.maxIterations}
              onChange={(v) => setEditForm({ ...editForm, maxIterations: v })}
              placeholder="1 ~ 1000，默认 200"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            单次提问里 Agent 最多循环调用模型多少次。默认 200，改后需重新选择该模型生效。
          </Typography.Text>

          <div className={styles.fieldDivider}>思考强度（可选）</div>

          <Field label="参数名">
            <Input
              value={editForm.thinkingParam}
              onChange={(v) => setEditForm({ ...editForm, thinkingParam: v })}
              placeholder="如 reasoning_effort"
            />
          </Field>
          <Field label="可选值（逗号分隔）">
            <Input
              value={editForm.thinkingValues}
              onChange={(v) => setEditForm({ ...editForm, thinkingValues: v })}
              placeholder="如 low, medium, high"
            />
          </Field>
          <Typography.Text type="tertiary" size="small">
            嵌套字段用点号分隔（如 thinking.budget_tokens）。留空则不发送该参数，
            退回默认的思考开关行为。
          </Typography.Text>
        </div>
      </Modal>

      {/* 添加 Key */}
      <Modal
        title={selected ? `为 ${selected.name} 添加 API Key` : '添加 API Key'}
        visible={keyOpen}
        onCancel={() => setKeyOpen(false)}
        onOk={() => void handleAddKey()}
        confirmLoading={busy}
        okText="加密保存"
        cancelText="取消"
      >
        <div className={styles.form}>
          <Field label="API Key">
            {/* autoComplete 显式声明，避免浏览器密码管理器把登录密码自动填进来 */}
            <Input
              mode="password"
              name="zhiyao-model-api-key"
              autoComplete="new-password"
              value={keyValue}
              onChange={setKeyValue}
              placeholder="粘贴完整的 API Key"
            />
          </Field>
          <Field label="权重（多 Key 负载均衡用）">
            <Input value={keyWeight} onChange={setKeyWeight} placeholder="100" />
          </Field>
          <Typography.Text type="warning" size="small">
            安全说明：Key 会以 Fernet 加密存储，保存后只能看到末 4 位，无法再次查看明文。
          </Typography.Text>
        </div>
      </Modal>
    </Page>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
    </div>
  )
}
