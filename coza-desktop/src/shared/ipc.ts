/**
 * IPC 通道名称常量
 *
 * 作用：集中定义所有 渲染进程 <-> 主进程 通信的通道名，
 *      避免在 preload / main 两侧手写字符串导致拼写不一致。
 *
 * 使用方式：
 *   - 主进程：ipcMain.handle(IPC.chatPrepare, handler)
 *   - preload：ipcRenderer.invoke(IPC.chatPrepare, ...)
 *   - 常量名用大驼峰，值用 `领域:动作` 格式，便于按域分组。
 */
export const IPC = {
  /* ===== 窗口控制 ===== */
  windowMinimize: 'window:minimize',        // 最小化窗口
  windowToggleMaximize: 'window:toggle-maximize', // 切换最大化/还原
  windowClose: 'window:close',              // 关闭窗口

  /* ===== 应用信息 ===== */
  appInfo: 'app:info',                      // 版本号、Electron/Node 版本、userData 路径

  /* ===== 全局设置 ===== */
  settingsGet: 'settings:get',              // 读取 settings.json
  settingsSave: 'settings:save',           // 合并写入 settings.json

  /* ===== 网关凭据的本机存储 ===== */
  authTokenGet: 'auth:token:get',
  authTokenSet: 'auth:token:set',

  /* ===== 工作区 ===== */
  workspacePick: 'workspace:pick',          // 弹出系统目录选择框
  workspaceRecent: 'workspace:recent',      // 最近打开的工作区列表
  workspaceRename: 'workspace:rename',      // 重命名项目（仅展示名）
  workspaceRemove: 'workspace:remove',      // 从项目列表移除
  workspaceTree: 'workspace:tree',          // 按相对路径列出目录（文件树惰性加载）
  workspaceRead: 'workspace:read',          // 读取工作区内的文本文件（预览 / 引用）
  workspaceList: 'workspace:list',          // 递归列目录，供模型 list_workspace_dir 工具
  workspaceSearch: 'workspace:search',      // 关键词搜索内容，供模型 search_workspace 工具
  workspaceShell: 'workspace:shell',        // 在 PowerShell 执行命令，供模型 run_shell_command 工具
  workspaceWritePreview: 'workspace:write:preview', // 计算改动的 diff，不落盘（审批用）
  workspaceWriteApply: 'workspace:write:apply',     // 校验通过后真正写入文件

  /* ===== 敏感操作的人工审批 ===== */
  dialogConfirm: 'dialog:confirm',          // 系统确认弹窗（读文件 / 执行命令 / 改代码前）

  /* ===== 会话 ===== */
  sessionsList: 'sessions:list',            // 会话列表（侧栏用）
  sessionCreate: 'session:create',          // 新建会话
  sessionGet: 'session:get',                // 读取单个会话完整内容
  sessionDelete: 'session:delete',          // 删除会话

  /* ===== 对话的本地上下文与持久化 ===== */
  chatPrepare: 'chat:prepare',
  chatComplete: 'chat:complete',

  /* ===== 长期记忆 ===== */
  memoryGet: 'memory:get',                  // 读取长期记忆文本
  memorySave: 'memory:save'                 // 保存长期记忆文本
} as const
