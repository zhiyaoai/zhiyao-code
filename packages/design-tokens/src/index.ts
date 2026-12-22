/**
 * @zywork/design-tokens — 设计令牌（全产品唯一来源）。
 *
 * 两个运行时表达：
 * - `tokens.ts`：供 JS 消费（Electron 窗口色、xterm 主题、品牌色注入）
 * - `base.css`：供 CSS 消费（99% 的 UI 都是样式），入口为 `@zywork/design-tokens/base.css`
 *
 * 两者是同一套值的两套写法——CSS 与 JS 无法共享常量，
 * 改任何一边都要同步另一边。
 *
 * 原 `themes.ts` 里的 ideTheme / adminTheme 已删除：
 * 它们从未被任何应用引用，且与 base.css 的取值冲突（13px vs 14px、圆角 4px vs 6px）。
 * 现在密度差异由各端 global.css 的语义别名决定，不再维护第二套主题表。
 */

export * from './tokens.js'
