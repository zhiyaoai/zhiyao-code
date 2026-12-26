import React from 'react'
import ReactDOM from 'react-dom/client'

import { applyBrandTokens } from '@zhiyao/design-tokens'

// Semi 的主题令牌（--semi-color-* / --semi-border-radius-*）
// 只存在于主题包的 SCSS 里，必须显式引入，否则组件样式全部取不到变量。
import '@douyinfe/semi-theme-default/scss/global.scss'
import './styles/global.css'

import { App } from './App'

// 品牌色由 design-tokens 统一注入，global.css 里的同名值只作首屏兜底
applyBrandTokens()

const root = document.getElementById('root')
if (!root) throw new Error('找不到 #root 挂载点')

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
