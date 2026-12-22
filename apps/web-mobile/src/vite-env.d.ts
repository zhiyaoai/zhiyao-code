/// <reference types="vite/client" />

/** 构建期注入的 API 地址（同源反代时为空字符串） */
interface ImportMetaEnv {
  readonly VITE_API_BASE?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
