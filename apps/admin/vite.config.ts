import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  base: './',
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5174,
    strictPort: true,
  },
  css: {
    preprocessorOptions: {
      scss: {
        // Semi 的主题 SCSS 仍用 @import，Dart Sass 3 才会移除该语法；
        // 文件在依赖里无法修改，这里只静音警告，不掩盖编译错误。
        silenceDeprecations: ['import'],
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Semi 体积较大，单独分包便于缓存。
          // 不单独拆 react：pnpm 的 peer 副本路径形如
          // .pnpm/@douyinfe+semi-ui@x/node_modules/react，
          // 按路径前缀拆分会把同一份 react 拆进两个 chunk，造成循环依赖。
          if (id.includes('@douyinfe')) return 'semi'
          return undefined
        },
      },
    },
  },
})
