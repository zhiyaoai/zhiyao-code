/**
 * 模型选择器。
 *
 * 数据源有两个：
 * 1. 后端下发的平台模型（走后端计费）
 * 2. 本机配置的自定义模型（BYOK 直连，不扣积分）
 *
 * 两组选项用 OptGroup 隔开，避免用户分不清「用平台的」和「用自己的」。
 *
 * 两个实现要点：
 * 1. **必须用 children（OptGroup / Option）语法，不能用 optionList**。
 *    Semi 的 optionList 会把所有项塞进同一个隐式分组，`type: 'group'`
 *    只是普通属性，分组标题根本不会渲染——之前「平台模型」那几个字
 *    其实是个可点的普通选项，点了会传 undefined 给 onChange。
 * 2. **倍率用 renderOptionItem 自绘**。Semi 默认选项行只有一个文本节点，
 *    做不出「左名称右倍率」的两端对齐；而给 label 传 JSX 会破坏
 *    触发器的选中回填（label 被当纯文本用）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'

import { IconChevronDownStroked, Popover, Select } from '@/semi'
import { fetchModels, type ModelInfo } from '@/lib/apiClient'
import { useAuthStore } from '@/stores/useAuthStore'
import { useChatStore } from '@/stores/useChatStore'
import { useCustomModelStore } from '@/stores/useCustomModelStore'

import styles from './ModelSelector.module.css'

/** 选项值：平台模型是数字，自定义模型是 `custom:<id>` 字符串 */
type ModelValue = number | string

/**
 * 下拉箭头：统一用线性 Stroked 版。
 *
 * Semi 的 Select 默认箭头是实心粗描边图标（IconChevronDown），
 * 与全项目「只用线性图标」的规范冲突——在输入区这种小控件里，
 * 实心箭头比旁边的 + 号明显重一档。
 */
export const SELECT_ARROW = <IconChevronDownStroked size="extra-small" />

/** 选项行渲染参数（Semi 的 renderOptionItem 回调契约的子集） */
interface OptionRow {
  label?: React.ReactNode
  value?: string | number
  selected?: boolean
  focused?: boolean
  className?: string
  onClick?: (e: React.MouseEvent) => void
  onMouseEnter?: (e: React.MouseEvent) => void
}

export function ModelSelector() {
  const token = useAuthStore((s) => s.token)
  const {
    modelId,
    customModelId,
    modelThinkingValue,
    setModelId,
    setCustomModelId,
    setModelWindow,
    setModelMaxIterations,
    setModelThinkingValue,
  } = useChatStore()
  const customModels = useCustomModelStore((s) => s.models)

  const [models, setModels] = useState<ModelInfo[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!token) return

    let cancelled = false
    setLoading(true)

    void fetchModels(token)
      .then((list) => {
        if (cancelled) return
        setModels(list)
        // 未选择时用默认模型
        if (!useChatStore.getState().modelId && !useChatStore.getState().customModelId && list.length > 0) {
          const preferred = list.find((m) => m.is_default) ?? list[0]!
          setModelId(preferred.id)
        }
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
  }, [token, setModelId])

  /**
   * 当前模型的思考强度可选值。
   *
   * 平台模型取后台配置，自定义模型取用户填的；都没有则为空数组。
   * 渲染用的是 `thinkingValuesOf`（按行取，供悬停气泡），这里只服务
   * 「换模型时重置档位」这一个逻辑。
   */
  const thinkingValues: string[] = useMemo(() => {
    if (customModelId) {
      return customModels.find((m) => m.id === customModelId)?.thinkingValues ?? []
    }
    return models.find((x) => x.id === modelId)?.thinking_values ?? []
  }, [customModelId, customModels, modelId, models])

  /*
   * 把当前模型的上下文窗口、轮数上限与思考强度同步到 store。
   *
   * 为什么放在这里：模型列表只有本组件持有；而运行时与使用率气泡都需要
   * 窗口值做分母，运行时还需要轮数上限与思考强度。
   * 平台模型取后台配置，自定义模型取用户填的值，缺失时回退 128K / 200 轮。
   *
   * 思考强度只在「模型变了」时重置为第一个可选值：若依赖里带上
   * thinkingValues（每次 fetch 都是新数组引用），用户手动选的档位
   * 会被下一次渲染覆盖回默认值。
   */
  const lastModelKey = useRef<string | null>(null)
  useEffect(() => {
    const currentKey = customModelId ? `custom:${customModelId}` : String(modelId ?? '')
    if (customModelId) {
      const cm = customModels.find((m) => m.id === customModelId)
      setModelWindow(cm?.contextWindow || 128_000)
      setModelMaxIterations(cm?.maxIterations || 200)
    } else {
      const m = models.find((x) => x.id === modelId)
      if (m) {
        setModelWindow(m.context_window || 128_000)
        setModelMaxIterations(m.max_iterations || 200)
      }
    }

    if (lastModelKey.current === currentKey) return
    lastModelKey.current = currentKey
    // 换模型才重置思考强度；同一模型内用户选的值保持不变
    setModelThinkingValue(thinkingValues[0] ?? null)
  }, [
    modelId,
    customModelId,
    models,
    customModels,
    thinkingValues,
    setModelWindow,
    setModelMaxIterations,
    setModelThinkingValue,
  ])

  /**
   * 倍率查表：value → 显示文案。
   *
   * 自定义模型（BYOK）不消耗平台额度，没有倍率概念，
   * 因此不出现在表里，渲染时自然不显示右侧倍率。
   * 1.0x 是标准倍率，显示出来只是噪音；只有偏离标准时才提示。
   */
  const multiplierOf = useMemo(() => {
    const map = new Map<string, string>()
    for (const m of models) {
      if (m.credit_multiplier && m.credit_multiplier !== 1) {
        map.set(String(m.id), `${m.credit_multiplier.toFixed(2)}x`)
      }
    }
    return map
  }, [models])

  /**
   * 每个模型的思考强度可选值（选项 value → 可选值列表）。
   *
   * 悬停气泡按行取值，所以必须建表而不是只看当前模型：
   * 用户可能想看别的模型支持哪些档位再决定换不换。
   */
  const thinkingValuesOf = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const m of models) {
      if (m.thinking_values?.length) map.set(String(m.id), m.thinking_values)
    }
    for (const m of customModels) {
      if (m.thinkingValues?.length) map.set(`custom:${m.id}`, m.thinkingValues)
    }
    return map
  }, [models, customModels])

  if (models.length === 0 && customModels.length === 0) {
    return (
      <span className={styles.empty}>
        {loading ? '加载模型…' : '无可用模型'}
      </span>
    )
  }

  const currentValue: ModelValue | undefined = customModelId
    ? `custom:${customModelId}`
    : (modelId ?? undefined)
  /** 当前选中值的字符串形式（气泡里判断「是不是这个模型」用） */
  const currentValueKey = currentValue === undefined ? '' : String(currentValue)

  return (
    <Select<ModelValue>
      className={styles.select}
      size="small"
      borderless
      value={currentValue}
      onChange={(v) => {
        if (typeof v === 'number') {
          setModelId(v)
          return
        }
        if (typeof v === 'string' && v.startsWith('custom:')) {
          setCustomModelId(v.slice('custom:'.length))
        }
      }}
      placeholder="选择模型"
      arrowIcon={SELECT_ARROW}
      /*
       * 自绘选项行：左侧模型名，右侧倍率。
       * 只作用于下拉行，不影响触发器里的选中值显示。
       */
      renderOptionItem={(props: OptionRow) => {
        const value = props.value === undefined ? '' : String(props.value)
        const multiplier = multiplierOf.get(value)
        const rowThinking = thinkingValuesOf.get(value) ?? []
        const rowModel = models.find((m) => String(m.id) === value)
        const rowCustom = customModels.find((m) => `custom:${m.id}` === value)
        const caps = rowModel?.capabilities ?? {}
        /*
         * 悬停气泡：展示该模型的能力与思考强度。
         *
         * 为什么放在气泡里而不是常驻在下拉底部：
         * 思考强度是**每个模型各不相同**的配置（有的支持 4 档、有的只有开关），
         * 常驻一块只能显示「当前模型」的档位，用户看别的模型时无从判断。
         * 悬停气泡能逐行给出「这个模型支持什么、有哪些档位」。
         *
         * 气泡里的按钮必须阻止冒泡：外层行是「选中该模型」的可点区域，
         * 不阻止的话点档位会连带触发选中并把下拉关掉。
         */
        /*
         * 只列「用户会因此换模型」的能力。
         * fc（函数调用）几乎每个模型都是 true，写进气泡只是噪音。
         */
        const hasCaps = Boolean(caps.vision) || Boolean(caps.thinking)
        const showPopover = hasCaps || rowThinking.length > 0

        const row = (
          <div
            className={`${props.className ?? ''} ${styles.optionRow}`}
            onClick={props.onClick}
            onMouseEnter={props.onMouseEnter}
            role="option"
            aria-selected={Boolean(props.selected)}
          >
            <span className={styles.optionName}>{props.label}</span>
            {multiplier && <span className={styles.optionMultiplier}>{multiplier}</span>}
          </div>
        )

        if (!showPopover) return row

        return (
          <Popover
            /*
             * 气泡放在下拉**左侧**：下拉本身贴屏幕右边，右侧没有空间，
             * 放在左边才不会被裁掉。
             */
            position="leftTop"
            trigger="hover"
            showArrow={false}
            mouseEnterDelay={200}
            mouseLeaveDelay={120}
            autoAdjustOverflow
            contentClassName={styles.capPopover}
            content={
              <div
                /* 阻止冒泡：点气泡里的档位不能触发「选中模型 + 关闭下拉」 */
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
              >
                {hasCaps && (
                  <>
                    <div className={styles.capTitle}>可用功能</div>
                    <ul className={styles.capList}>
                      {caps.vision ? <li>图片理解</li> : null}
                      {caps.thinking ? <li>推理模型</li> : null}
                    </ul>
                  </>
                )}
                {rowThinking.length > 0 && (
                  <>
                    <div className={styles.capTitle}>思考强度</div>
                    <div className={styles.capOptions} role="radiogroup" aria-label="思考强度">
                      {rowThinking.map((v) => {
                        /* 只有「当前选中模型」才回显真实档位；其他模型显示未选中态 */
                        const active = value === currentValueKey && modelThinkingValue === v
                        return (
                          <button
                            key={v}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            className={`${styles.capOption} ${active ? styles.capOptionActive : ''}`}
                            onClick={() => {
                              /*
                               * 选档位时若该模型不是当前模型，先切模型。
                               *
                               * 必须先写 lastModelKey：切模型会触发同步 effect，
                               * 它看到「模型变了」就会把档位重置成第一个可选值，
                               * 把用户刚点的这一档冲掉。提前记下新 key 让它跳过重置。
                               */
                              if (value !== currentValueKey) {
                                lastModelKey.current = value
                                if (rowCustom) setCustomModelId(rowCustom.id)
                                else if (rowModel) setModelId(rowModel.id)
                              }
                              setModelThinkingValue(v)
                            }}
                          >
                            {v}
                          </button>
                        )
                      })}
                    </div>
                  </>
                )}
              </div>
            }
          >
            {row}
          </Popover>
        )
      }}
      /*
       * 输入区在面板底部，下方没有空间，Semi 会自动向上翻转。
       * 显式声明 top 避免「有时上有时下」的抖动。
       * autoAdjustOverflow 关掉：它会在浮层可能被裁剪时改变方向，
       * 是「位置忽上忽下」的直接原因。
       */
      position="top"
      spacing={4}
      autoAdjustOverflow={false}
      /*
       * 浮层不跟随触发器宽度：触发器在输入区里可能只有一百多像素，
       * 跟随会让模型名被截断。浮层宽度由内容决定，最小 220px
       * （模型名 + 倍率两端对齐需要更宽的行）。
       */
      dropdownMatchSelectWidth={false}
      dropdownStyle={{ minWidth: 220 }}
    >
      {models.length > 0 && (
        <Select.OptGroup label="平台模型">
          {models.map((m) => (
            <Select.Option key={m.id} value={m.id} label={m.name} />
          ))}
        </Select.OptGroup>
      )}
      {customModels.length > 0 && (
        <Select.OptGroup label="我的模型（不扣积分）">
          {customModels.map((m) => (
            <Select.Option key={m.id} value={`custom:${m.id}`} label={m.name} />
          ))}
        </Select.OptGroup>
      )}
    </Select>
  )
}
