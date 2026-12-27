import { app, BrowserWindow, ipcMain, session, Menu, protocol } from 'electron'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Controller } from './controller'
import { logger } from '../services/log'
import { i18n } from '../../shared/i18n'
import { configureNativeNotifications } from '../services/notifications'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
protocol.registerSchemesAsPrivileged([{ scheme: 'galaxy-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } }])
const developmentUrl = !app.isPackaged ? process.env.VITE_DEV_SERVER_URL : undefined
const rendererUrl = developmentUrl || pathToFileURL(path.join(root, 'dist/index.html')).href
configureNativeNotifications()
const dataDirectory = (!app.isPackaged && process.env.CLIENT_TEST_DATA) || path.join(app.getPath('appData'), app.isPackaged ? 'ShareVideoDownloader' : 'ShareVideoDownloader-dev')
mkdirSync(dataDirectory, { recursive: true })
app.setPath('userData', dataDirectory)
const primaryInstance = app.requestSingleInstanceLock()
const log = logger('app')
let window: BrowserWindow | null = null
let controller: Controller
let shutdown: Promise<void> | undefined
let shutdownFinished = false
let activationRequested = false
if (!primaryInstance) app.quit()
else {
  app.on('second-instance', showWindow)
  app.on('activate', showWindow)
  void app.whenReady().then(async () => {
    log.info(`启动 v${app.getVersion()} · ${process.platform}-${process.arch} · Electron ${process.versions.electron} · ${app.isPackaged ? '安装版' : '开发环境'} · 数据目录 ${app.getPath('userData')}`)
    controller = new Controller(() => window, showWindow)
    await controller.restoreTasks()
    protocol.handle('galaxy-media', async request => {
      try {
        const url = new URL(request.url)
        if (url.hostname === 'preview') {
          if (!['GET', 'HEAD'].includes(request.method) || url.search || url.hash || !/^\/[0-9a-f-]{36}$/.test(url.pathname)) return new Response(null, { status: 404 })
          return await controller.previewResponse(url.pathname.slice(1), request)
        }
        return new Response(null, { status: 404 })
      } catch { return new Response(null, { status: 404 }) }
    })
    ipcMain.handle('desktop:command', (event, name: unknown, input: unknown) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url.split('#')[0] !== rendererUrl.split('#')[0]) return { ok: false, message: i18n.t('desktop:errors.untrustedPage') }
      return controller.command(name, input)
    })
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    // macOS keeps its menu: the app menu lives in the system bar and carries the edit shortcuts.
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
    createWindow()
    if (activationRequested) showWindow()
    await controller.initialize()
  }).catch(error => { log.error('启动失败', error); app.quit() })
}
function createWindow(): void {
  if (window && !window.isDestroyed()) return
  const iconPath = path.join(app.getAppPath(), app.isPackaged ? 'dist/tray.png' : 'public/tray.png')
  const created = new BrowserWindow({ title: '视频下载器', icon: iconPath, width: 560, height: 800, minWidth: 360, minHeight: 460, backgroundColor: '#f4f5ef', webPreferences: { preload: path.join(root, 'dist-electron/preload/index.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  window = created
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.on('will-navigate', (event, url) => { if (url !== rendererUrl) event.preventDefault() })
  created.webContents.on('will-attach-webview', event => event.preventDefault())
  created.on('closed', () => { if (window === created) window = null })
  void created.loadURL(rendererUrl)
}
function showWindow(): void {
  if (!app.isReady() || !controller) { activationRequested = true; return }
  activationRequested = false
  if (!window) createWindow()
  if (window?.isMinimized()) window.restore()
  window?.show()
  window?.focus()
}
app.on('before-quit', event => {
  if (!controller || shutdownFinished) return
  event.preventDefault()
  // Keep main alive until cancelled workers exit and remove their private files.
  shutdown ||= controller.stop().catch(error => { log.warn('Shutdown cleanup failed', error) }).finally(() => { shutdownFinished = true; app.quit() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
