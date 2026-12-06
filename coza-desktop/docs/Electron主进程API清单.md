# Electron 主进程 API 清单（Coast Desktop）

> 范围：`src/main` 与 `src/preload` 中实际用到的 Electron API，以及它们在本项目中的用途。
> 说明：只列实际用到的，未使用的常见 API 放在文末，便于区分「能力」和「现状」。

---

## 1. 一句话架构

```
Renderer（React）
   │  只能调用 window.coast.*（preload 白名单）
   ▼
Preload（contextBridge）
   │  ipcRenderer.invoke(channel, payload) / ipcRenderer.on(channel)
   ▼
Main（ipcMain.handle(channel, listener)）
   │  dialog / fs / safeStorage / fetch / BrowserWindow
   ▼
系统能力 / 网关 / 本地文件
```

主进程是唯一能同时接触 **Node、系统能力、网络、密钥** 的进程；渲染层只拿 UI 数据和事件。

---

## 2. 应用生命周期（`app`）

| API | 用途 | 位置 |
| --- | --- | --- |
| `app.requestSingleInstanceLock()` | 单实例锁，避免开多个窗口抢会话文件 | `main/index.ts` |
| `app.on('second-instance')` | 第二次启动时聚焦已有窗口 | `main/index.ts` |
| `app.whenReady()` | 等待 Electron 初始化完成后注册 IPC、创建窗口 | `main/index.ts` |
| `app.on('activate')` | macOS 点击 Dock 时重建窗口 | `main/index.ts` |
| `app.on('window-all-closed')` | 非 macOS 关窗即退出 | `main/index.ts` |
| `app.quit()` | 单实例锁失败时退出 | `main/index.ts` |
| `app.getVersion()` | 设置面板展示版本号 | `main/ipc.ts` |
| `app.getPath('userData')` | 会话、设置、记忆、密钥的根目录 | `main/store.ts`、`main/ipc.ts` |

---

## 3. 窗口（`BrowserWindow` / `screen`）

| API | 用途 | 位置 |
| --- | --- | --- |
| `new BrowserWindow(options)` | 创建无边框主窗口 | `main/window.ts` |
| `screen.getPrimaryDisplay().workAreaSize` | 按屏幕可用区域计算初始尺寸 | `main/window.ts` |
| `win.once('ready-to-show', ...)` | 首帧准备好后再显示，避免白屏 | `main/window.ts` |
| `win.show()` | 显示窗口 | `main/window.ts` |
| `win.loadURL(...)` | 开发态加载 Vite dev server | `main/window.ts` |
| `win.loadFile(...)` | 生产态加载打包后的 `index.html` | `main/window.ts` |
| `win.minimize()` | 标题栏最小化 | `main/ipc.ts` |
| `win.maximize()` / `win.unmaximize()` | 标题栏最大化/还原 | `main/ipc.ts` |
| `win.isMaximized()` | 返回切换后的最大化状态 | `main/ipc.ts` |
| `win.close()` | 标题栏关闭 | `main/ipc.ts` |
| `BrowserWindow.getAllWindows()` | 向所有窗口广播事件 | `main/ipc.ts` |
| `BrowserWindow.fromWebContents(...)` | 由 IPC 发送者反查窗口，用于窗口级弹窗 | `main/ipc.ts` |
| `win.isDestroyed()` | 广播前判断窗口是否已销毁 | `main/ipc.ts` |
| `win.isMinimized()` / `win.restore()` / `win.focus()` | 第二实例唤醒已有窗口 | `main/index.ts` |

### 窗口安全配置（`main/window.ts`）

```ts
webPreferences: {
  preload: join(__dirname, '../preload/index.js'),
  contextIsolation: true,   // 渲染层 JS 与 preload 作用域隔离
  nodeIntegration: false,   // 渲染层没有 require / process
  sandbox: false,           // preload 需要加载本地模块
  spellcheck: false
}
```

> `sandbox: false` 意味着 preload 拥有 Node 能力，所以安全重点落在：
> 1）不把 `ipcRenderer` 直接暴露给渲染层；2）主进程校验所有入参；3）窗口打开一律 deny。

---

## 4. WebContents（页面内容）

| API | 用途 | 位置 |
| --- | --- | --- |
| `win.webContents.send(channel, payload)` | 主进程 → 渲染层的事件推送（流式增量、登录失效） | `main/ipc.ts` |
| `win.webContents.on('before-input-event')` | 无边框窗口手动支持 F12 / Ctrl+Shift+I 打开 DevTools | `main/window.ts` |
| `win.webContents.toggleDevTools()` | 开关开发者工具 | `main/window.ts` |
| `win.webContents.setWindowOpenHandler(...)` | 拦截 `window.open`，改用系统浏览器打开，禁止新开 Electron 窗口 | `main/window.ts` |
| `event.sender`（`ipcMain` 回调参数） | 拿到发起调用的 `WebContents`，再反查窗口 | `main/ipc.ts` |

---

## 5. 系统对话框（`dialog`）

| API | 用途 | 位置 |
| --- | --- | --- |
| `dialog.showOpenDialog(win, options)` | 选择工作区目录、选择知识库文件 | `main/ipc.ts` |
| `dialog.showOpenDialog(options)` | 没有窗口时的兜底调用 | `main/ipc.ts` |

两处调用：

- `workspace:pick`：`properties: ['openDirectory']`
- `rag:import`：`properties: ['openFile', 'multiSelections']` + 扩展名过滤

> 之所以要 `BrowserWindow.fromWebContents(event.sender)`：把对话框挂到调用它的窗口上，形成模态关系，避免对话框跑到别的窗口后面。

---

## 6. 安全存储（`safeStorage`）

| API | 用途 | 位置 |
| --- | --- | --- |
| `safeStorage.isEncryptionAvailable()` | 判断系统钥匙串/DPAPI 是否可用 | `main/secrets.ts` |
| `safeStorage.encryptString(token)` | 加密网关 JWT | `main/secrets.ts` |
| `safeStorage.decryptString(buffer)` | 读取时解密 JWT | `main/secrets.ts` |

存储格式：`enc:<base64>`；系统不支持加密时降级为 `raw:<base64>`（只编码不加密，仅用于开发环境）。

---

## 7. IPC 主进程侧（`ipcMain`）

### 7.1 请求-响应：`ipcMain.handle`

| 通道 | 渲染层调用 | 入参 | 返回值 |
| --- | --- | --- | --- |
| `window:minimize` | `window.coast.window.minimize()` | 无 | `void` |
| `window:toggle-maximize` | `window.coast.window.toggleMaximize()` | 无 | `boolean` |
| `window:close` | `window.coast.window.close()` | 无 | `void` |
| `app:info` | `window.coast.app.info()` | 无 | `{ version, electron, node, userData }` |
| `settings:get` | `window.coast.settings.get()` | 无 | `AppSettings` |
| `settings:save` | `window.coast.settings.save(patch)` | `Partial<AppSettings>` | `AppSettings` |
| `auth:login` | `window.coast.auth.login(...)` | `{ username, password }` | `AuthSession` |
| `auth:session` | `window.coast.auth.session()` | 无 | `AuthSession \| null` |
| `auth:logout` | `window.coast.auth.logout()` | 无 | `void` |
| `workspace:pick` | `window.coast.workspace.pick()` | 无 | `{ root, name } \| null` |
| `workspace:recent` | `window.coast.workspace.recent()` | 无 | `RecentWorkspaceInfo[]` |
| `workspace:tree` | `window.coast.workspace.tree(relPath)` | `string` | `FileNode[]` |
| `workspace:read` | `window.coast.workspace.readFile(relPath)` | `string` | `WorkspaceFileContent` |
| `sessions:list` | `window.coast.sessions.list()` | 无 | `SessionMeta[]` |
| `session:create` | `window.coast.sessions.create()` | 无 | `Session` |
| `session:get` | `window.coast.sessions.get(id)` | `string` | `Session \| null` |
| `session:delete` | `window.coast.sessions.remove(id)` | `string` | `SessionMeta[]` |
| `chat:send` | `window.coast.chat.send(payload)` | `SendPayload` | `{ ok, error? }` |
| `chat:abort` | `window.coast.chat.abort(runId)` | `string` | `boolean` |
| `rag:list` | `window.coast.rag.list()` | 无 | `RagDocMeta[]` |
| `rag:import` | `window.coast.rag.import()` | 无 | `{ ok, message, docs }` |
| `rag:remove` | `window.coast.rag.remove(id)` | `string` | `RagDocMeta[]` |
| `rag:clear` | `window.coast.rag.clear()` | 无 | `RagDocMeta[]` |
| `memory:get` | `window.coast.memory.get()` | 无 | `string` |
| `memory:save` | `window.coast.memory.save(text)` | `string` | `boolean` |

### 7.2 主进程 → 渲染层：`webContents.send`

| 通道 | 触发时机 | 载荷 |
| --- | --- | --- |
| `auth:unauthorized` | JWT 过期或请求返回 401 | `{ reason?, message? }` |
| `chat:event` | 一轮生成的状态、增量、工具、结束 | `AgentEvent` |

`chat:event` 的 `AgentEvent`：

```ts
| { type: 'run:start'; runId; session }
| { type: 'run:status'; runId; stage }
| { type: 'run:delta'; runId; text }
| { type: 'run:tool'; runId; name; args }
| { type: 'run:end'; runId; session; persistenceError? }
```

---

## 8. `workspace.pick()` 全链路

以「选择主工作区」为例，一次 `invoke` 的完整路径：

```
① Renderer
   useAppStore.pickWorkspace()
     → window.coast.workspace.pick()

② Preload（src/preload/index.ts）
   workspace: {
     pick: () => ipcRenderer.invoke(IPC.workspacePick)
   }
   // IPC.workspacePick === 'workspace:pick'

③ Main（src/main/ipc.ts）
   ipcMain.handle(IPC.workspacePick, async (event) => {
     const win = BrowserWindow.fromWebContents(event.sender)
     const result = win
       ? await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: '选择主工作区' })
       : await dialog.showOpenDialog({ properties: ['openDirectory'], title: '选择主工作区' })

     if (result.canceled || !result.filePaths.length) return null
     const root = result.filePaths[0]
     saveSettings({ workspaceRoot: root })
     addRecentWorkspace(root)
     const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root
     return { root, name }
   })

④ Electron 把返回值序列化，resolve ② 的 Promise

⑤ Preload 把结果交回 Renderer

⑥ Renderer 继续：
   recent = await window.coast.workspace.recent()
   settings = await window.coast.settings.get()
   set({ recent, settings, activeSession: ... })
```

关键点：

- `workspacePick` 只是**通道常量**，本身不执行任何逻辑；真正的处理函数是 `ipcMain.handle` 的第二个参数。
- `BrowserWindow.fromWebContents(event.sender)` 的作用是拿到「谁调用的」，把系统对话框挂到该窗口上。
- 返回值必须可序列化，`null` 表示用户取消了选择。

---

## 9. IPC 通信的格式要求

### 9.1 通道名

- 必须是字符串，**发送方和接收方完全一致**（大小写、冒号、空格都算）。
- 本项目用 `src/shared/ipc.ts` 的 `IPC` 常量统一，避免主进程和 preload 各写一份。
- 同一个通道只能 `ipcMain.handle` 一次，重复注册会抛错。

### 9.2 载荷与返回值：结构化克隆（Structured Clone）

`invoke` 的参数和 `handle` 的返回值都会经过结构化克隆，**不是** JSON 序列化。

可以用：

- 基本类型：`string` / `number` / `boolean` / `null` / `undefined`
- 数组、普通对象
- `Date`、`Map`、`Set`、`ArrayBuffer`、TypedArray

不能用：

- 函数、Symbol
- DOM 节点
- 带方法的类实例（原型链会丢失）
- 循环引用（部分场景可以，但不要依赖）

传了不支持的会报类似 `An object could not be cloned`。

### 9.3 错误传递

- 主进程 `handle` 里 `throw new Error('...')`，渲染层的 `invoke` Promise 会 reject。
- 渲染层收到的错误消息通常带前缀：`Error invoking remote method 'workspace:pick': ...`。
- 所以业务错误建议两种方式之一：
  1. 抛出 Error，让渲染层 `try/catch`；
  2. 返回 `{ ok: false, error }`，由渲染层决定 UI（本项目 `chat:send` 用这种）。

### 9.4 同步 / 异步

- 只用 `invoke` / `handle`（异步、返回 Promise）。
- 不要用 `ipcRenderer.sendSync`：它会阻塞渲染进程，流式场景绝对不能用。
- 主进程处理耗时任务时不要阻塞事件循环；本项目把 SSE 解析放在异步循环里，合帧用 `setTimeout`。

### 9.5 事件推送

- 主进程用 `webContents.send(channel, payload)`，渲染层用 `ipcRenderer.on(channel, handler)`。
- 订阅必须能取消（preload 的 `subscribe` 返回 unsubscribe），否则组件卸载后仍会收到事件、造成泄漏。
- 事件载荷同样受结构化克隆限制。

### 9.6 安全要求

- **不要暴露 `ipcRenderer` 本体**，只暴露具体方法；否则 XSS 可以调用任意通道。
- 主进程要把渲染层当“不可信输入”：本项目在 `workspace:tree` 里用 `relative()` 做路径越界校验。
- 工作区文件读取（`workspace:read`）额外做了：`realpath` 后的越界校验、敏感文件（`.env`、私钥等）拦截、二进制文件拦截、单文件 256 KB 截断；附加到模型上下文时再按 16k 字符截断，避免撑爆上下文。
- 文件路径、URL 这类参数在主进程再校验一次，不能只靠渲染层。
- 返回给渲染层的数据不包含 JWT、厂商 Key 等敏感字段。

### 9.7 注册时机

`ipcMain.handle` 必须在渲染层调用之前注册。本项目在 `app.whenReady()` 里先 `registerIpc()`，再 `createMainWindow()`，见 `main/index.ts`。

---

## 10. Preload 侧用到的 Electron API

| API | 用途 |
| --- | --- |
| `contextBridge.exposeInMainWorld('coast', api)` | 把白名单 API 挂到 `window.coast` |
| `ipcRenderer.invoke(channel, payload)` | 请求-响应 |
| `ipcRenderer.on(channel, handler)` | 订阅主进程事件 |
| `ipcRenderer.removeListener(channel, handler)` | 取消订阅，防止泄漏 |

`contextBridge` 的限制：只能传递可克隆的值和函数；函数会被代理到隔离世界，不能把 `ipcRenderer` 直接塞进去。

---

## 11. 本项目未使用的常见 API（避免误解）

| API | 说明 |
| --- | --- |
| `ipcRenderer.send` / `ipcMain.on` | 单向消息；本项目统一用 invoke + event |
| `ipcRenderer.sendSync` | 同步阻塞，不推荐 |
| `webContents.executeJavaScript` | 主进程注入脚本；本项目不需要 |
| `session` / `net` / `protocol` | 自定义协议、代理、Cookie；本项目用 Node `fetch` |
| `Menu` / `Tray` / `Notification` | 菜单、托盘、系统通知；当前无 |
| `clipboard` | 系统剪贴板；复制走渲染层 `navigator.clipboard` |
| `nativeTheme` | 深色模式；当前固定浅色 |
| `globalShortcut` | 全局快捷键；当前只有窗口内 F12 |
| `utilityProcess` / `Worker` | 子进程/线程；当前没有重计算任务 |

---

## 12. 快速索引

| 你想找 | 文件 |
| --- | --- |
| 窗口创建与安全配置 | `src/main/window.ts` |
| IPC 注册与流式运行循环 | `src/main/ipc.ts` |
| SSE 解析与事件标准化 | `src/main/assistant.ts` |
| JWT 加密存储 | `src/main/secrets.ts` |
| 会话/设置/记忆持久化 | `src/main/store.ts` |
| 知识库上传 | `src/main/knowledge.ts` |
| 通道常量 | `src/shared/ipc.ts` |
| `window.coast` 契约 | `src/shared/api.ts` |
| 代码预览面板 | `src/renderer/src/components/FilePreview` |
| preload 白名单 | `src/preload/index.ts` |
