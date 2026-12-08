import { BrowserWindow, screen, shell } from 'electron'
import { join } from 'node:path'
import { APP_URL } from './appProtocol'

export function createMainWindow(): BrowserWindow {
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const width = Math.min(1320, Math.max(1024, workArea.width - 80))
  const height = Math.min(880, Math.max(660, workArea.height - 60))

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 1024,
    minHeight: 660,
    show: false,
    frame: false,
    backgroundColor: '#faf9f7',
    title: 'Coast Desktop',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win.show())

  // 无边框窗口没有系统菜单，DevTools 快捷键需要手动注册
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key.toLowerCase()
    const isF12 = input.key === 'F12'
    const isInspect = input.control && input.shift && key === 'i'
    if (!isF12 && !isInspect) return
    event.preventDefault()
    win.webContents.toggleDevTools()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  // 挂载 preload 的窗口只加载应用页面。
  win.webContents.on('will-navigate', (event) => event.preventDefault())

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadURL(APP_URL)
  }

  return win
}
