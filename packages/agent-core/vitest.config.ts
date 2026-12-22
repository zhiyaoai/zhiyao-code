import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

/** 工作区内的包在测试时直接指向源码，避免必须先构建依赖包 */
function workspaceAlias(name: string, relativePath: string) {
  return { find: name, replacement: fileURLToPath(new URL(relativePath, import.meta.url)) }
}

export default defineConfig({
  resolve: {
    alias: [
      workspaceAlias('@zywork/protocol', '../protocol/src/index.ts'),
      workspaceAlias('@zywork/tool-registry', '../tool-registry/src/index.ts'),
    ],
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/index.ts', 'src/**/*.d.ts'],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
  },
})
