/**
 * electron-vite 构建配置
 *
 * electron-vite 把 Electron 应用拆成三段独立构建：
 *   - main     主进程（Node 环境，输出 CJS 到 out/main/）
 *   - preload  预加载脚本（输出 CJS 到 out/preload/）
 *   - renderer 渲染进程（Vite + React，输出静态资源到 out/renderer/）
 *
 * 三段各自独立配置：plugins / resolve.alias / build.input。
 * externalizeDepsPlugin() 的作用是把 node_modules 里的依赖标记为外部依赖
 * （不打进 bundle，运行时从 node_modules 加载），减小产物体积。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { GATEWAY_PREFIX, gatewayOrigin } from './src/shared/gateway'

/** 共享目录别名：三段都可以用 @shared 指向 src/shared */
const sharedAlias = { '@shared': resolve(__dirname, 'src/shared') }

/**
 * 把 variables.less 的内容读出来作为 additionalData，
 * 这样每个 .less 文件都能直接用 @brand 等变量，无需手动 @import。
 * 用 fs.readFileSync 而不是 @import，是因为 @import 绝对路径在 less 加载器里会报错。
 */
const lessVars = readFileSync(resolve(__dirname, 'src/renderer/src/styles/variables.less'), 'utf-8')

export default defineConfig({
  /* ===== 主进程 ===== */
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } }
    }
  },

  /* ===== 预加载脚本 ===== */
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } }
    }
  },

  /* ===== 渲染进程（React + Vite） ===== */
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    server: {
      proxy: {
        [GATEWAY_PREFIX + '/']: {
          target: gatewayOrigin(process.env.COZA_GATEWAY_ORIGIN),
          changeOrigin: true,
          rewrite: (path) => path.slice(GATEWAY_PREFIX.length)
        }
      }
    },
    resolve: {
      // @ 指向渲染进程源码根目录；@shared 指向共享目录
      alias: { ...sharedAlias, '@': resolve(__dirname, 'src/renderer/src') }
    },
    plugins: [react()],
    css: {
      preprocessorOptions: {
        less: {
          javascriptEnabled: true,
          // 把 Less 变量内联到每个 .less 文件顶部
          additionalData: lessVars
        }
      }
    },
    build: {
      rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } }
    }
  }
})
