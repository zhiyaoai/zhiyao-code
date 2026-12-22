/**
 * @zywork/tool-registry — 工具 schema 定义与平台适配器接口。
 *
 * 本包只定义"工具长什么样"，不定义"工具怎么执行"。
 * 执行由各端的 ToolExecutor 实现注入。
 */

export * from './types.js'
export * from './registry.js'
