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
    port: 5176,
    strictPort: true,
    host: '127.0.0.1',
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
    chunkSizeWarningLimit: 800,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Semi 体积较大，单独分包；不拆 react 以避免循环依赖
          if (id.includes('@douyinfe')) return 'semi'
          return undefined
        },
      },
    },
  },
})
