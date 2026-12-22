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

/*
 * 管理端固定暗色。
 *
 * 必须在挂载前设置：Semi 的整套 --semi-* 令牌按
 * `body[theme-mode="dark"]` 选择器切换，晚一帧就会出现白底闪屏。
 *
 * 为什么固定而不做切换：这是运营后台，不是用户每天待几小时的 IDE。
 * 暗色让密集表格与长表单更耐看，也免去「两档主题都要验证一遍」的维护成本。
 * 桌面端仍然是可切换的（用户自己选的编辑器主题），两者互不影响。
 */
document.body.setAttribute('theme-mode', 'dark')

// 品牌色由 design-tokens 统一注入，global.css 里的同名值只作首屏兜底
applyBrandTokens()

const root = document.getElementById('root')
if (!root) {
  throw new Error('找不到 #root 挂载点')
}

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
