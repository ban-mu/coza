/**
 * IPC 通道名称常量
 *
 * 作用：集中定义所有 渲染进程 <-> 主进程 通信的通道名，
 *      避免在 preload / main 两侧手写字符串导致拼写不一致。
 *
 * 使用方式：
 *   - 主进程：ipcMain.handle(IPC.chatSend, handler)
 *   - preload：ipcRenderer.invoke(IPC.chatSend, ...)
 *   - 常量名用大驼峰，值用 `领域:动作` 格式，便于按域分组。
 *
 * 通信模式（两种）：
 *   1. 请求-响应：invoke / handle（一次性，有返回值）
 *   2. 事件推送：send / on（单向流式，如模型增量 token、审批请求）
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

  /* ===== 模型供应商 ===== */
  authLogin: 'auth:login',                  // 固定企业网关账号密码登录
  authSession: 'auth:session',              // 恢复并校验安全存储中的会话
  authLogout: 'auth:logout',                // 主动退出并清除网关 JWT
  authUnauthorized: 'auth:unauthorized',    // 【事件推送】JWT 到期或请求返回 401

  /* ===== 工作区 ===== */
  workspacePick: 'workspace:pick',          // 弹出系统目录选择框
  workspaceRecent: 'workspace:recent',      // 最近打开的工作区列表
  workspaceTree: 'workspace:tree',          // 按相对路径列出目录（文件树惰性加载）
  workspaceRead: 'workspace:read',          // 读取工作区内的文本文件（预览 / 引用）

  /* ===== 会话 ===== */
  sessionsList: 'sessions:list',            // 会话列表（侧栏用）
  sessionCreate: 'session:create',          // 新建会话
  sessionGet: 'session:get',                // 读取单个会话完整内容
  sessionDelete: 'session:delete',          // 删除会话

  /* ===== 对话 / Agent 运行 ===== */
  chatSend: 'chat:send',                    // 发起一次对话（触发 Agent 循环）
  chatAbort: 'chat:abort',                  // 中断当前生成
  chatEvent: 'chat:event',                  // 【事件推送】流式输出、工具调用、运行状态

  /* ===== MCP 服务 ===== */

  /* ===== 企业知识库（服务端 RAG） ===== */
  ragList: 'rag:list',                      // 知识库文档列表（coza-server）
  ragImport: 'rag:import',                  // 选择本地文档并上传到 coza-server 入库
  ragRemove: 'rag:remove',                  // 删除单个文档
  ragClear: 'rag:clear',                    // 清空知识库

  /* ===== 长期记忆 ===== */
  memoryGet: 'memory:get',                  // 读取长期记忆文本
  memorySave: 'memory:save',                // 保存长期记忆文本

  /* ===== 开发调试：主进程网络请求记录 ===== */
  netLogList: 'netlog:list',                // 读取已采集的请求记录
  netLogClear: 'netlog:clear',              // 清空记录
  netLogEvent: 'netlog:event'               // 【事件推送】有新的/更新的请求记录
} as const
