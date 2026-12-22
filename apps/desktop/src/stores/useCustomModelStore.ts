/**
 * 用户自定义模型（BYOK 直连）。
 *
 * 设计要点：
 * 1. **纯客户端能力**：配置存本机，Key 用 Electron safeStorage 加密后
 *    再落 localStorage，永远不上传后端、不进日志。
 * 2. **不扣积分**：直连上游时完全不经过后端计费链路，
 *    所以这里不需要任何额度字段。
 * 3. **安全降级策略**：safeStorage 不可用（部分 Linux 无 keyring）时，
 *    拒绝保存 Key 并给出明确提示，而不是悄悄存明文。
 *
 * 持久化结构：`apiKey` 字段存的是 base64 密文，前缀 `enc:` 用于区分
 * 历史明文数据（旧版本或解密失败时按未配置处理）。
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/** 加密前缀：有它才说明是 safeStorage 密文 */
const ENC_PREFIX = 'enc:'

/** 单个自定义模型配置 */
export interface CustomModel {
  id: string
  /** 显示名 */
  name: string
  /** 上游模型名，如 deepseek-chat */
  model: string
  /** 上游地址，如 https://api.deepseek.com/v1 */
  baseUrl: string
  /** 加密后的 API Key（enc: + base64） */
  apiKey: string
  /** 上下文窗口（token） */
  contextWindow: number
  /** 单次最大输出（token） */
  maxTokens: number
  /**
   * 采样温度（0~2）。undefined 表示用上游默认值。
   *
   * 不设默认 0.7：推理类模型（o 系列、deepseek-reasoner）官方要求
   * 温度为 1，强塞 0.7 会被上游拒绝或行为异常。
   */
  temperature?: number
  /**
   * 单次任务的最大工具调用轮数。undefined 表示用运行时默认值（200）。
   *
   * 复杂重构任务可能需要更多轮；简单问答调小可以更快止损。
   */
  maxIterations?: number
  /**
   * 思考强度的参数路径（点号分隔），如 reasoning_effort。
   *
   * 各家字段不同：OpenAI 用 reasoning_effort、Qwen 用 enable_thinking、
   * Anthropic 用 thinking.budget_tokens。留空则不发送该参数。
   */
  thinkingParam?: string
  /** 思考强度的可选值列表（用户在对话面板里从中选一个） */
  thinkingValues?: string[]
}

/** 新建时用户填写的明文表单 */
export type CustomModelDraft = Omit<CustomModel, 'id' | 'apiKey'> & {
  apiKey: string
}

interface CustomModelState {
  models: CustomModel[]
  /** 新增（apiKey 为明文，内部加密） */
  addModel: (draft: CustomModelDraft) => Promise<void>
  /** 更新（apiKey 为明文；留空表示不改） */
  updateModel: (id: string, draft: Partial<CustomModelDraft>) => Promise<void>
  removeModel: (id: string) => void
  /** 取明文 Key（解密失败返回 null） */
  resolveApiKey: (id: string) => Promise<string | null>
  /** 按 id 取配置 */
  getModel: (id: string) => CustomModel | undefined
}

/** 调主进程加密；不可用时抛错，由调用方提示用户 */
async function encryptKey(plaintext: string): Promise<string> {
  const api = window.desktopAPI?.secret
  if (!api) throw new Error('当前环境不支持加密存储，请在桌面客户端中使用')

  const available = await api.isAvailable()
  if (!available.ok || !available.data) {
    throw new Error('系统加密服务不可用，无法安全保存 API Key')
  }

  const result = await api.encrypt(plaintext)
  if (!result.ok) throw new Error(`加密失败：${result.error}`)
  return ENC_PREFIX + result.data
}

function newId(): string {
  return `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

export const useCustomModelStore = create<CustomModelState>()(
  persist(
    (set, get) => ({
      models: [],

      addModel: async (draft) => {
        const apiKey = await encryptKey(draft.apiKey)
        const model: CustomModel = {
          id: newId(),
          name: draft.name.trim(),
          model: draft.model.trim(),
          baseUrl: draft.baseUrl.trim().replace(/\/+$/, ''),
          apiKey,
          contextWindow: draft.contextWindow,
          maxTokens: draft.maxTokens,
          ...(draft.temperature !== undefined ? { temperature: draft.temperature } : {}),
          ...(draft.maxIterations !== undefined ? { maxIterations: draft.maxIterations } : {}),
          ...(draft.thinkingParam ? { thinkingParam: draft.thinkingParam } : {}),
          ...(draft.thinkingValues?.length ? { thinkingValues: draft.thinkingValues } : {}),
        }
        set((s) => ({ models: [...s.models, model] }))
      },

      updateModel: async (id, draft) => {
        const existing = get().models.find((m) => m.id === id)
        if (!existing) return

        // apiKey 留空表示沿用旧值（编辑时不会回显明文）
        const apiKey =
          draft.apiKey && draft.apiKey.trim() ? await encryptKey(draft.apiKey.trim()) : existing.apiKey

        set((s) => ({
          models: s.models.map((m) => {
            if (m.id !== id) return m
            const next: CustomModel = {
              ...m,
              ...(draft.name !== undefined ? { name: draft.name.trim() } : {}),
              ...(draft.model !== undefined ? { model: draft.model.trim() } : {}),
              ...(draft.baseUrl !== undefined
                ? { baseUrl: draft.baseUrl.trim().replace(/\/+$/, '') }
                : {}),
              ...(draft.contextWindow !== undefined ? { contextWindow: draft.contextWindow } : {}),
              ...(draft.maxTokens !== undefined ? { maxTokens: draft.maxTokens } : {}),
              apiKey,
            }
            /*
             * 这两项支持「清空回到默认」，不能用条件展开：
             * 用户把输入框删空时传 undefined，语义是「删掉这个字段」，
             * 而不是「保留旧值」——保留旧值会让用户永远无法取消设置。
             * exactOptionalPropertyTypes 下必须用 delete，不能赋 undefined。
             */
            if (draft.temperature !== undefined) next.temperature = draft.temperature
            else delete next.temperature
            if (draft.maxIterations !== undefined) next.maxIterations = draft.maxIterations
            else delete next.maxIterations
            if (draft.thinkingParam) next.thinkingParam = draft.thinkingParam
            else delete next.thinkingParam
            if (draft.thinkingValues?.length) next.thinkingValues = draft.thinkingValues
            else delete next.thinkingValues
            return next
          }),
        }))
      },

      removeModel: (id) => set((s) => ({ models: s.models.filter((m) => m.id !== id) })),

      resolveApiKey: async (id) => {
        const model = get().models.find((m) => m.id === id)
        if (!model) return null
        if (!model.apiKey.startsWith(ENC_PREFIX)) return null

        const api = window.desktopAPI?.secret
        if (!api) return null

        const result = await api.decrypt(model.apiKey.slice(ENC_PREFIX.length))
        return result.ok ? result.data : null
      },

      getModel: (id) => get().models.find((m) => m.id === id),
    }),
    {
      name: 'zywork:custom-models',
      partialize: (state) => ({ models: state.models }),
    },
  ),
)
