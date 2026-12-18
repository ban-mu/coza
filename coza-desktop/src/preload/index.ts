/**
 * Preload 脚本
 *
 * 位置：渲染进程加载页面前执行，是唯一能同时访问 DOM 和 Node API 的地方。
 * 作用：把主进程的能力经过白名单包装后，通过 contextBridge 暴露给渲染进程，
 *      渲染进程只能调用 `window.coza.*`，不能直接 require('fs') 等。
 *
 * 安全设计：
 *   - contextIsolation: true → 渲染进程的 JS 拿不到 preload 的作用域。
 *   - 只暴露具体方法，不暴露 ipcRenderer 本体（否则等于把整个主进程送出去）。
 *   - 通道名来自 shared/ipc.ts，保证和主进程一致。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc'
import type { CozaApi } from '@shared/api'

/**
 * 暴露给渲染进程的 API 对象（window.coza）。
 * 每个方法最终都走 ipcRenderer.invoke（请求-响应）。
 */
const api: CozaApi = {
  /* ===== 窗口控制 ===== */
  window: {
    minimize: () => ipcRenderer.invoke(IPC.windowMinimize),
    toggleMaximize: () => ipcRenderer.invoke(IPC.windowToggleMaximize),
    close: () => ipcRenderer.invoke(IPC.windowClose)
  },

  /* ===== 应用信息 ===== */
  app: {
    info: () => ipcRenderer.invoke(IPC.appInfo)
  },

  /* ===== 设置 ===== */
  settings: {
    get: () => ipcRenderer.invoke(IPC.settingsGet),
    save: (patch) => ipcRenderer.invoke(IPC.settingsSave, patch)
  },

  /* ===== 网关凭据的本机存储 ===== */
  auth: {
    getToken: () => ipcRenderer.invoke(IPC.authTokenGet),
    setToken: (token) => ipcRenderer.invoke(IPC.authTokenSet, token)
  },

  /* ===== 工作区 ===== */
  workspace: {
    pick: () => ipcRenderer.invoke(IPC.workspacePick),
    recent: () => ipcRenderer.invoke(IPC.workspaceRecent),
    rename: (root, name) => ipcRenderer.invoke(IPC.workspaceRename, root, name),
    remove: (root) => ipcRenderer.invoke(IPC.workspaceRemove, root),
    tree: (relPath) => ipcRenderer.invoke(IPC.workspaceTree, relPath),
    readFile: (relPath, range) => ipcRenderer.invoke(IPC.workspaceRead, relPath, range),
    list: (relPath, depth) => ipcRenderer.invoke(IPC.workspaceList, relPath, depth),
    search: (query, relPath, maxResults) =>
      ipcRenderer.invoke(IPC.workspaceSearch, query, relPath, maxResults),
    shell: (command, cwd) => ipcRenderer.invoke(IPC.workspaceShell, command, cwd),
    previewWrite: (request) => ipcRenderer.invoke(IPC.workspaceWritePreview, request),
    applyWrite: (request) => ipcRenderer.invoke(IPC.workspaceWriteApply, request)
  },

  /* ===== 敏感操作的人工审批 ===== */
  dialog: {
    confirm: (options) => ipcRenderer.invoke(IPC.dialogConfirm, options)
  },

  /* ===== 会话 ===== */
  sessions: {
    list: () => ipcRenderer.invoke(IPC.sessionsList),
    create: (workspaceRoot?: string) => ipcRenderer.invoke(IPC.sessionCreate, workspaceRoot),
    get: (id) => ipcRenderer.invoke(IPC.sessionGet, id),
    remove: (id) => ipcRenderer.invoke(IPC.sessionDelete, id)
  },

  /* ===== 对话的本地上下文与持久化 ===== */
  chat: {
    prepare: (payload) => ipcRenderer.invoke(IPC.chatPrepare, payload),
    complete: (result) => ipcRenderer.invoke(IPC.chatComplete, result)
  },

  /* ===== 长期记忆 ===== */
  memory: {
    get: () => ipcRenderer.invoke(IPC.memoryGet),
    save: (text) => ipcRenderer.invoke(IPC.memorySave, text)
  }
}

/** 把 api 挂到 window.coza，渲染进程即可通过 window.coza.xxx 调用 */
contextBridge.exposeInMainWorld('coza', api)
