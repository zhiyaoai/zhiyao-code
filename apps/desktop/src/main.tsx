import React from 'react'
import ReactDOM from 'react-dom/client'

import { applyBrandTokens } from '@zywork/design-tokens'

// Semi 的主题令牌（--semi-color-* / --semi-border-radius-*）
// 只存在于主题包的 SCSS 里，必须显式引入，否则组件样式全部取不到变量。
import '@douyinfe/semi-theme-default/scss/global.scss'
// 设计令牌值层（--zw-*）：全产品唯一来源，必须先于 global.css 引入
import '@zywork/design-tokens/base.css'
import './styles/global.css'

import { App } from './App'
import { applyPlatform, applyTheme, readStoredTheme } from './lib/theme'

// 品牌色由 design-tokens 统一注入，global.css 里的同名值只作首屏兜底
applyBrandTokens()

// 首帧前同步应用主题与平台标记，避免闪屏与标题栏避让错位
applyTheme(readStoredTheme())
applyPlatform()

const root = document.getElementById('root')
if (!root) {
  throw new Error('找不到 #root 挂载点')
}

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
