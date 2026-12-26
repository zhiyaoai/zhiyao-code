/**
 * @zhiyao/agent-core — 可移植的 Agent 运行时。
 *
 * 纯 TypeScript，零平台依赖。桌面端、CLI、未来移动端共用同一份实现。
 */

export * from './types.js'
export { AgentRuntime } from './runtime.js'
export {
  createSubAgentRunner,
  SUB_AGENT_TOOLS,
  getSubAgentTools,
  getSubAgentBudget,
  type SubAgentRunnerDeps,
} from './subagent.js'
export { classifyCommand, needsApproval, describeRisk } from './approval.js'
export {
  compressMessages,
  groupAtomic,
  type CompressionOptions,
  type CompressionResult,
  type CompressionPrefs,
  type ToolResultMode,
} from './compression.js'
