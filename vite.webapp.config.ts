import { defineConfig } from 'vite'
import { resolve } from 'node:path'

// 网页版（在线版）的构建。
//
// 与桌面端共用 src/renderer/ 里的编辑器内核与主题 CSS，
// 外壳在 src/webapp/。服务端（src/server/）不参与这个构建，
// 它单独用 tsc 编译（见 tsconfig.server.json）。
//
// base 用相对的：部署到云服务器时可能挂在子路径下（/colamd/），
// 绝对路径的 /assets/xxx 会在子路径下 404。
export default defineConfig({
  root: resolve(__dirname, 'src/webapp'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'dist-webapp'),
    emptyOutDir: true,
    rollupOptions: {
      input: { index: resolve(__dirname, 'src/webapp/index.html') }
    }
  }
})
