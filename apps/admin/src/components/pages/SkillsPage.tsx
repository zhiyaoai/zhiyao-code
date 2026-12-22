/*
 * 技能管理页（平台资产）。
 *
 * 运营在这里维护技能内容，桌面端「设置 → 技能」里的「平台技能」
 * 区段就能看到并安装。
 *
 * 为什么是「填 Markdown」而不是「上传文件」：
 * 技能本体就是一个 SKILL.md（几 KB 文本），存数据库 TEXT 列即可。
 * 走文件上传会引入 python-multipart 依赖、对象存储/容器持久卷选型、
 * 解压与路径校验一整套基础设施——收益为零。
 *
 * 表单里的 name 会作为桌面端落盘目录名（`<userData>/skills/<name>/`），
 * 所以限制为字母/数字/连字符/下划线；中文展示名放 title。
 */

import { useCallback, useEffect, useRef, useState } from 'react'

import { EmptyBlock, LoadingBlock, Page, PageHeader, SectionCard } from '@/components/PageShell'
import {
  ApiError,
  createSkill,
  deleteSkill,
  fetchSkill,
  fetchSkills,
  importSkillZip,
  updateSkill,
  uploadSkillIcon,
  type AdminSkill,
  type AdminSkillFile,
  type SkillImportResult,
} from '@/lib/apiClient'
import {
  Button,
  Checkbox,
  IconSearchStroked,
  Input,
  Modal,
  Popconfirm,
  Select,
  Switch,
  Table,
  Tag,
  TextArea,
  Toast,
  Typography,
} from '@/semi'
import { useAuthStore } from '@/stores/useAuthStore'

import styles from './SkillsPage.module.css'

/** 新建/编辑表单状态（数值与开关都由受控 state 承载） */
interface SkillForm {
  name: string
  title: string
  description: string
  content: string
  version: string
  category: string
  /** 图标 data URL；null 表示未设置 */
  icon: string | null
  is_active: boolean
  sort_order: string
  /** references/ 下的参考文档 */
  files: AdminSkillFile[]
}

const EMPTY_FORM: SkillForm = {
  name: '',
  title: '',
  description: '',
  content: '',
  version: '1.0.0',
  category: 'general',
  icon: null,
  is_active: true,
  sort_order: '0',
  files: [],
}

/** 新建时的正文模板：给运营一个能直接改的骨架 */
const CONTENT_TEMPLATE = `# 技能名

## 适用场景

（写清楚：什么情况下用这个技能。这段要具体，模型靠它判断是否该读本技能）

## 步骤

1. 
2. 

## 注意事项

- 
`

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className={styles.field}>
      <span className={styles.fieldLabel}>{label}</span>
      {children}
    </div>
  )
}

/**
 * 图标上传控件。
 *
 * 图标存在后端 DB 里（data URL），不做对象存储：
 * 当前部署没有持久卷，写本地磁盘重启即丢。
 *
 * 只允许位图（PNG/JPEG/WebP/GIF），SVG 会被后端拒绝——
 * SVG 可内嵌 <script>，渲染进页面就是存储型 XSS。
 */
function IconPicker({
  token,
  value,
  onChange,
}: {
  token: string
  value: string | null
  onChange: (next: string | null) => void
}) {
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const pick = async (file: File | undefined) => {
    if (!file) return
    if (file.size > 128 * 1024) {
      Toast.warning('图标不能超过 128KB，请先压缩')
      return
    }
    setBusy(true)
    try {
      const res = await uploadSkillIcon(token, file)
      onChange(res.icon)
      Toast.success(`已上传（${(res.size / 1024).toFixed(1)}KB）`)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '上传失败')
    } finally {
      setBusy(false)
      // 清空 input，否则同一文件再次选择不会触发 change
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  return (
    <div className={styles.iconPicker}>
      <div
        className={styles.iconPreview}
        onClick={() => inputRef.current?.click()}
        title={value ? '点击更换图标' : '点击上传图标'}
      >
        {value ? (
          <img src={value} alt="技能图标" />
        ) : (
          <span className={styles.iconPlaceholder}>{busy ? '…' : '＋'}</span>
        )}
      </div>
      <div className={styles.iconMeta}>
        <span className={styles.fieldLabel}>
          {value ? '已设置图标' : '未设置图标（列表里会显示首字母）'}
        </span>
        <span className={styles.iconHint}>
          PNG / JPEG / WebP / GIF，≤128KB。不支持 SVG（存在脚本注入风险）。
        </span>
        <div className={styles.rowActions}>
          <Button
            size="small"
            theme="light"
            loading={busy}
            onClick={() => inputRef.current?.click()}
          >
            {value ? '更换' : '上传'}
          </Button>
          {value && (
            <Button size="small" theme="borderless" type="danger" onClick={() => onChange(null)}>
              移除
            </Button>
          )}
        </div>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        style={{ display: 'none' }}
        onChange={(e) => void pick(e.target.files?.[0])}
      />
    </div>
  )
}

/** 附加文件路径校验（与后端 _FILE_PATH_RE 同规则） */
const FILE_PATH_RE =
  /^(references|scripts)\/(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]{0,120}\.[A-Za-z0-9]{1,10}$/

/**
 * 附加文件编辑器。
 *
 * 允许 references/ 与 scripts/ 下的任意层级文件：真实技能包普遍是
 * 嵌套结构（lark-im 有 references/card/components/ 三层），
 * 且 lark-sheets、office-plugin 都带 scripts/。
 *
 * 交互选择：一个下拉选文件 + 一个 textarea 编辑当前文件，
 * 而不是「每个文件一个 textarea 竖排」——后者在 20 个文件时
 * 会变成一屏滚动条，找文件比编辑还费劲。
 */
function FilesEditor({
  files,
  onChange,
}: {
  files: AdminSkillFile[]
  onChange: (next: AdminSkillFile[]) => void
}) {
  const [active, setActive] = useState(0)
  const [newPath, setNewPath] = useState('')

  const current = files[active] ?? null

  const add = () => {
    const path = newPath.trim().replace(/\\/g, '/')
    if (!FILE_PATH_RE.test(path)) {
      Toast.warning('路径必须形如 references/xxx.md 或 scripts/xxx.py（支持子目录）')
      return
    }
    if (files.some((f) => f.path === path)) {
      Toast.warning('该路径已存在')
      return
    }
    onChange([...files, { path, content: '# 标题\n\n' }])
    setNewPath('')
    setActive(files.length)
  }

  const remove = (index: number) => {
    const next = files.filter((_, i) => i !== index)
    onChange(next)
    setActive((prev) => Math.max(0, Math.min(prev, next.length - 1)))
  }

  const updateContent = (content: string) => {
    if (!current) return
    onChange(files.map((f, i) => (i === active ? { ...f, content } : f)))
  }

  return (
    <div className={styles.filesEditor}>
      <div className={styles.filesHead}>
        <span className={styles.fieldLabel}>
          参考文档与脚本（可选，references/ 或 scripts/ 下，支持子目录）
        </span>
        <span className={styles.filesCount}>共 {files.length} 个</span>
      </div>

      <div className={styles.filesBar}>
        <Select
          size="small"
          value={String(active)}
          disabled={files.length === 0}
          onChange={(v) => setActive(Number(v))}
          optionList={
            files.length === 0
              ? [{ label: '（暂无文件）', value: '0' }]
              : files.map((f, i) => ({ label: f.path, value: String(i) }))
          }
          className={styles.fileSelect}
        />
        <Input
          size="small"
          value={newPath}
          placeholder="references/api.md"
          onChange={setNewPath}
          style={{ width: 220 }}
        />
        <Button size="small" theme="light" onClick={add}>
          添加
        </Button>
        <Button
          size="small"
          theme="borderless"
          type="danger"
          disabled={!current}
          onClick={() => remove(active)}
        >
          删除当前
        </Button>
      </div>

      {current ? (
        <TextArea
          value={current.content}
          rows={12}
          className={styles.contentInput}
          onChange={(v) => updateContent(v)}
        />
      ) : (
        <p className={styles.filesEmpty}>
          还没有参考文档。技能只在 SKILL.md 里写不下时，才需要拆成多个文档。
        </p>
      )}
    </div>
  )
}

/**
 * zip 导入弹窗。
 *
 * 流程：选/拖一个 zip → 后端解析 → 展示解析结果 → 运营确认 → 落库。
 * 为什么不在前端解析：要读 frontmatter、剥外层目录、过滤测试脚本，
 * 这套规则必须与后端一致，放前端就会出现「前端说能导入、后端 400」。
 *
 * 「覆盖同名」是个显式勾选而不是自动：技能名是全局唯一键，
 * 误覆盖会直接改掉线上所有用户装到的内容。
 */
function ImportDialog({
  visible,
  token,
  onClose,
  onDone,
}: {
  visible: boolean
  token: string
  onClose: () => void
  onDone: () => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [overwrite, setOverwrite] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<SkillImportResult | null>(null)
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const reset = () => {
    setFile(null)
    setOverwrite(false)
    setBusy(false)
    setError(null)
    setResult(null)
    setDragging(false)
  }

  const close = () => {
    reset()
    onClose()
  }

  const pick = (picked: File | null | undefined) => {
    setError(null)
    setResult(null)
    if (!picked) return
    if (!picked.name.toLowerCase().endsWith('.zip')) {
      setError('只支持 .zip 格式的技能包')
      return
    }
    setFile(picked)
  }

  const submit = async () => {
    if (!file) {
      setError('请先选择一个 zip 文件')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const data = await importSkillZip(token, file, overwrite)
      setResult(data)
      Toast.success(data.created ? `已导入「${data.title}」` : `已覆盖「${data.title}」`)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '导入失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title="导入技能包（zip）"
      visible={visible}
      onCancel={close}
      footer={
        <div className={styles.rowActions}>
          <Button size="small" theme="borderless" onClick={close}>
            {result ? '关闭' : '取消'}
          </Button>
          {!result && (
            <Button
              size="small"
              theme="solid"
              type="primary"
              loading={busy}
              disabled={!file}
              onClick={() => void submit()}
            >
              开始导入
            </Button>
          )}
          {result && (
            <Button
              size="small"
              theme="solid"
              type="primary"
              onClick={() => {
                reset()
                onDone()
                onClose()
              }}
            >
              完成
            </Button>
          )}
        </div>
      }
      width={680}
    >
      <div className={styles.formBody}>
        <div
          className={`${styles.dropZone} ${dragging ? styles.dropZoneActive : ''}`}
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragging(false)
            pick(e.dataTransfer.files?.[0])
          }}
        >
          <span className={styles.dropTitle}>
            {file ? file.name : '把技能 zip 拖到这里，或点击选择'}
          </span>
          <span className={styles.dropHint}>
            包根目录需有 SKILL.md（也支持统一放在一层子目录下）。
            references/ 与 scripts/ 会一并导入；测试脚本与二进制文件自动跳过。
          </span>
          {file && (
            <span className={styles.dropHint}>
              {(file.size / 1024).toFixed(1)} KB
            </span>
          )}
        </div>
        <input
          ref={inputRef}
          type="file"
          accept=".zip"
          style={{ display: 'none' }}
          onChange={(e) => pick(e.target.files?.[0])}
        />

        <Checkbox checked={overwrite} onChange={(e) => setOverwrite(Boolean(e.target.checked))}>
          覆盖同名技能（不勾选时同名会报冲突）
        </Checkbox>

        {error && <p className={styles.importError}>{error}</p>}

        {result && (
          <>
            <div className={styles.previewGrid}>
              <span className={styles.previewKey}>技能名</span>
              <span className={`${styles.previewValue} ${styles.previewMono}`}>
                {result.name}
              </span>
              <span className={styles.previewKey}>展示名</span>
              <span className={styles.previewValue}>{result.title}</span>
              <span className={styles.previewKey}>版本</span>
              <span className={styles.previewValue}>{result.version}</span>
              <span className={styles.previewKey}>描述</span>
              <span className={styles.previewValue}>{result.description}</span>
              <span className={styles.previewKey}>正文</span>
              <span className={styles.previewValue}>
                {(result.content ?? '').length.toLocaleString()} 字符
              </span>
              <span className={styles.previewKey}>附加文件</span>
              <span className={styles.previewValue}>{result.files?.length ?? 0} 个</span>
              <span className={styles.previewKey}>状态</span>
              <span className={styles.previewValue}>
                {result.created ? '新建' : '覆盖了同名技能'}
              </span>
            </div>

            {result.skipped.length > 0 && (
              <>
                <span className={styles.fieldLabel}>
                  已跳过 {result.skipped.length} 个文件：
                </span>
                <ul className={styles.skipList}>
                  {result.skipped.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}

export function SkillsPage() {
  const token = useAuthStore((s) => s.token)
  const [skills, setSkills] = useState<AdminSkill[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [keyword, setKeyword] = useState('')

  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState<SkillForm>(EMPTY_FORM)

  const [editOpen, setEditOpen] = useState(false)
  const [editId, setEditId] = useState<number | null>(null)
  const [editForm, setEditForm] = useState<SkillForm>(EMPTY_FORM)

  const [importOpen, setImportOpen] = useState(false)

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    try {
      setSkills(await fetchSkills(token, keyword.trim() || undefined))
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载技能失败')
    } finally {
      setLoading(false)
    }
  }, [token, keyword])

  useEffect(() => {
    void load()
  }, [load])

  /** 表单校验：前后端同一套规则，避免「前端放过、后端 400」 */
  const validate = (f: SkillForm): string | null => {
    if (!f.name.trim()) return '技能名必填'
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(f.name.trim())) {
      return '技能名只能包含字母、数字、- 和 _，且不能以符号开头'
    }
    if (!f.title.trim()) return '展示名必填'
    if (!f.description.trim()) return '描述必填（决定模型是否自动选中）'
    if (!f.content.trim()) return '正文必填'
    return null
  }

  const handleCreate = async () => {
    if (!token) return
    const error = validate(form)
    if (error) {
      Toast.warning(error)
      return
    }
    setBusy(true)
    try {
      await createSkill(token, {
        name: form.name.trim(),
        title: form.title.trim(),
        description: form.description.trim(),
        content: form.content,
        version: form.version.trim() || '1.0.0',
        category: form.category.trim() || 'general',
        icon: form.icon,
        is_active: form.is_active,
        sort_order: Number(form.sort_order) || 0,
        files: form.files,
      })
      Toast.success('技能已创建')
      setCreateOpen(false)
      setForm(EMPTY_FORM)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '创建失败')
    } finally {
      setBusy(false)
    }
  }

  /** 打开编辑：必须先拉详情，列表里没有正文与附加文件 */
  const openEdit = async (row: AdminSkill) => {
    if (!token) return
    setBusy(true)
    try {
      const detail = await fetchSkill(token, row.id)
      setEditId(row.id)
      setEditForm({
        name: detail.name,
        title: detail.title,
        description: detail.description,
        content: detail.content ?? '',
        version: detail.version,
        category: detail.category,
        icon: detail.icon ?? null,
        is_active: detail.is_active,
        sort_order: String(detail.sort_order),
        files: detail.files ?? [],
      })
      setEditOpen(true)
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '加载详情失败')
    } finally {
      setBusy(false)
    }
  }

  const handleUpdate = async () => {
    if (!token || editId === null) return
    const error = validate(editForm)
    if (error) {
      Toast.warning(error)
      return
    }
    setBusy(true)
    try {
      await updateSkill(token, editId, {
        name: editForm.name.trim(),
        title: editForm.title.trim(),
        description: editForm.description.trim(),
        content: editForm.content,
        version: editForm.version.trim() || '1.0.0',
        category: editForm.category.trim() || 'general',
        icon: editForm.icon,
        is_active: editForm.is_active,
        sort_order: Number(editForm.sort_order) || 0,
        // 传完整列表 = 整体替换；后端据此删旧建新
        files: editForm.files,
      })
      Toast.success('已保存')
      setEditOpen(false)
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '保存失败')
    } finally {
      setBusy(false)
    }
  }

  const toggleActive = async (row: AdminSkill) => {
    if (!token) return
    try {
      await updateSkill(token, row.id, { is_active: !row.is_active })
      Toast.success(row.is_active ? '已下架' : '已上架')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '操作失败')
    }
  }

  const handleDelete = async (row: AdminSkill) => {
    if (!token) return
    try {
      await deleteSkill(token, row.id)
      Toast.success('已删除')
      await load()
    } catch (err) {
      Toast.error(err instanceof ApiError ? err.message : '删除失败')
    }
  }

  const columns = [
    {
      title: '图标',
      dataIndex: 'icon',
      width: 56,
      render: (v: string | null, row: AdminSkill) => (
        <div className={styles.rowIcon}>
          {v ? (
            <img src={v} alt="" />
          ) : (
            <span className={styles.rowIconFallback}>
              {(row.title || row.name).slice(0, 1).toUpperCase()}
            </span>
          )}
        </div>
      ),
    },
    { title: '技能名', dataIndex: 'name', width: 160 },
    { title: '展示名', dataIndex: 'title', width: 180 },
    {
      title: '描述',
      dataIndex: 'description',
      render: (v: string) => (
        <Typography.Text ellipsis={{ showTooltip: true }} style={{ maxWidth: 340 }}>
          {v}
        </Typography.Text>
      ),
    },
    { title: '版本', dataIndex: 'version', width: 90 },
    { title: '分类', dataIndex: 'category', width: 100 },
    {
      title: '安装量',
      dataIndex: 'install_count',
      width: 90,
    },
    {
      title: '状态',
      dataIndex: 'is_active',
      width: 90,
      render: (v: boolean) => (
        <Tag size="small" color={v ? 'green' : 'grey'}>
          {v ? '已上架' : '已下架'}
        </Tag>
      ),
    },
    {
      title: '操作',
      width: 190,
      render: (_: unknown, row: AdminSkill) => (
        <div className={styles.rowActions}>
          <Button size="small" theme="borderless" onClick={() => void openEdit(row)}>
            编辑
          </Button>
          <Button size="small" theme="borderless" onClick={() => void toggleActive(row)}>
            {row.is_active ? '下架' : '上架'}
          </Button>
          <Popconfirm
            title={`确认删除「${row.title}」？`}
            content="已安装到用户本地的副本不受影响"
            onConfirm={() => void handleDelete(row)}
          >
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
      <PageHeader
        title="技能管理"
        description="技能是写给模型的操作手册。上架后，桌面端「设置 → 技能」里可浏览并安装到本地"
        extra={
          <>
            <Input
              size="small"
              prefix={<IconSearchStroked />}
              placeholder="搜索技能名 / 展示名 / 描述"
              value={keyword}
              onChange={setKeyword}
              style={{ width: 240 }}
            />
            <Button theme="solid" type="primary" size="small" onClick={() => setCreateOpen(true)}>
              新增技能
            </Button>
            <Button size="small" onClick={() => setImportOpen(true)}>
              导入 zip
            </Button>
          </>
        }
      />

      <SectionCard flush>
        {loading ? (
          <LoadingBlock />
        ) : skills.length === 0 ? (
          <EmptyBlock title="还没有技能" description="点右上角「新增技能」创建第一个" />
        ) : (
          <Table
            columns={columns}
            dataSource={skills}
            rowKey="id"
            pagination={false}
            size="small"
          />
        )}
      </SectionCard>

      {/* ---------- zip 导入 ---------- */}
      {token && (
        <ImportDialog
          visible={importOpen}
          token={token}
          onClose={() => setImportOpen(false)}
          onDone={() => void load()}
        />
      )}

      {/* ---------- 新增 ---------- */}
      <Modal
        title="新增技能"
        visible={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void handleCreate()}
        confirmLoading={busy}
        okText="创建"
        cancelText="取消"
        width={720}
      >
        <div className={styles.formBody}>
          <Field label="技能名（同时作为安装目录名，只能字母/数字/-/_）">
            <Input
              value={form.name}
              placeholder="api-review"
              onChange={(v) => setForm({ ...form, name: v })}
            />
          </Field>
          <Field label="展示名">
            <Input
              value={form.title}
              placeholder="接口设计审查"
              onChange={(v) => setForm({ ...form, title: v })}
            />
          </Field>
          <Field label="描述（决定模型是否自动选中该技能，要写「做什么 + 何时用」）">
            <Input
              value={form.description}
              placeholder="审查 REST 接口设计是否合理，用户要求 review API 时使用"
              onChange={(v) => setForm({ ...form, description: v })}
            />
          </Field>
          <Field label="图标（桌面端技能卡片的展示图）">
            <IconPicker
              token={token ?? ''}
              value={form.icon}
              onChange={(icon) => setForm({ ...form, icon })}
            />
          </Field>
          <div className={styles.inlineFields}>
            <Field label="版本">
              <Input
                value={form.version}
                placeholder="1.0.0"
                onChange={(v) => setForm({ ...form, version: v })}
              />
            </Field>
            <Field label="分类">
              <Input
                value={form.category}
                placeholder="general"
                onChange={(v) => setForm({ ...form, category: v })}
              />
            </Field>
            <Field label="排序（小的在前）">
              <Input
                value={form.sort_order}
                placeholder="0"
                onChange={(v) => setForm({ ...form, sort_order: v })}
              />
            </Field>
          </div>
          <Field label="正文（Markdown，不含 frontmatter；name/description 会自动写入）">
            <TextArea
              className={styles.contentInput}
              value={form.content}
              placeholder={CONTENT_TEMPLATE}
              rows={12}
              onChange={(v) => setForm({ ...form, content: v })}
            />
          </Field>
          <FilesEditor files={form.files} onChange={(files) => setForm({ ...form, files })} />
          <div className={styles.templateRow}>
            <Button
              size="small"
              theme="borderless"
              onClick={() => setForm({ ...form, content: CONTENT_TEMPLATE })}
            >
              填入模板
            </Button>
            <label className={styles.switchRow}>
              <span>创建后立即上架</span>
              <Switch
                size="small"
                checked={form.is_active}
                onChange={(v) => setForm({ ...form, is_active: v })}
              />
            </label>
          </div>
        </div>
      </Modal>

      {/* ---------- 编辑 ---------- */}
      <Modal
        title="编辑技能"
        visible={editOpen}
        onCancel={() => setEditOpen(false)}
        onOk={() => void handleUpdate()}
        confirmLoading={busy}
        okText="保存"
        cancelText="取消"
        width={720}
      >
        <div className={styles.formBody}>
          <Field label="技能名（同时作为安装目录名）">
            <Input
              value={editForm.name}
              onChange={(v) => setEditForm({ ...editForm, name: v })}
            />
          </Field>
          <Field label="展示名">
            <Input
              value={editForm.title}
              onChange={(v) => setEditForm({ ...editForm, title: v })}
            />
          </Field>
          <Field label="描述（决定模型是否自动选中该技能）">
            <Input
              value={editForm.description}
              onChange={(v) => setEditForm({ ...editForm, description: v })}
            />
          </Field>
          <Field label="图标">
            <IconPicker
              token={token ?? ''}
              value={editForm.icon}
              onChange={(icon) => setEditForm({ ...editForm, icon })}
            />
          </Field>
          <div className={styles.inlineFields}>
            <Field label="版本（改内容时请升级，客户端据此提示更新）">
              <Input
                value={editForm.version}
                onChange={(v) => setEditForm({ ...editForm, version: v })}
              />
            </Field>
            <Field label="分类">
              <Input
                value={editForm.category}
                onChange={(v) => setEditForm({ ...editForm, category: v })}
              />
            </Field>
            <Field label="排序">
              <Input
                value={editForm.sort_order}
                onChange={(v) => setEditForm({ ...editForm, sort_order: v })}
              />
            </Field>
          </div>
          <Field label="正文（Markdown）">
            <TextArea
              className={styles.contentInput}
              value={editForm.content}
              rows={12}
              onChange={(v) => setEditForm({ ...editForm, content: v })}
            />
          </Field>
          <FilesEditor
            files={editForm.files}
            onChange={(files) => setEditForm({ ...editForm, files })}
          />
          <label className={styles.switchRow}>
            <span>上架（下架后客户端不可见、不可安装）</span>
            <Switch
              size="small"
              checked={editForm.is_active}
              onChange={(v) => setEditForm({ ...editForm, is_active: v })}
            />
          </label>
        </div>
      </Modal>
    </Page>
  )
}
