import { app, BrowserWindow } from 'electron'
import { registerAppProtocol } from './appProtocol'
import { registerIpc } from './ipc'
import { createMainWindow } from './window'

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  app.whenReady().then(() => {
    if (!process.env.ELECTRON_RENDERER_URL) registerAppProtocol()
    registerIpc()
    createMainWindow()

    app.on('activate', () => {
      if (!BrowserWindow.getAllWindows().length) createMainWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
