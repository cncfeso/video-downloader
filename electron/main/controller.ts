import { app, dialog, shell, clipboard, safeStorage, type BrowserWindow } from 'electron'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { commandSchemas, type ClientState, type DesktopReply, type DesktopState, type Job } from '../../shared/contracts'
import { Store } from '../services/store'
import { historyRecord, ResumeLinks } from '../services/privacy'
import { Engine, redact } from '../services/engine'
import { EmbeddedBrowser } from '../services/browser'
import { mediaResult, normalizeUrl } from '../services/media'
import { Parser, type DownloadSource, type ParsePlan } from '../services/parser'
import { VideoPreview } from '../services/preview'
import { i18n, setLocale } from '../../shared/i18n'
import { asAccessDenied } from '../services/access'
import { LoginRequired, VerificationRequired } from '../services/login'
import { channelsShareUrl, YUANBAO_LOGIN } from '../services/channels'
import { Queue } from '../services/queue'
import { logger, setVerbose } from '../services/log'
import { clearStalePreviews } from '../services/temporary-files'
import { NativeNotifications } from '../services/notifications'

const log = logger('controller')
const filesFor = (job: Job) => job.namingVersion === 2 ? job.files.filter(file => path.dirname(path.resolve(file)) === path.resolve(job.directory)) : job.files

// What a failed parse is reported as. Four refusals are told apart from one another and from an
// ordinary failure: a sign-in fixes the first, an entitled account the next two, and nothing the last.
// Anything that named no wall keeps its own message rather than being dressed up as a permission
// problem. The login window opens on the page that failed, which is where the platform's own prompt
// is - offered for the three walls a different account could lift, and not for 'encrypted', where it
// would be an offer that changes nothing.
function refusal(error: unknown, url: string): ClientState['parse'] {
  const denied = asAccessDenied(error)
  const login = !denied && error instanceof LoginRequired
  // A challenge page is answered in the same window as a login, on the page that was being read.
  const verify = !denied && error instanceof VerificationRequired
  let target: string | undefined
  try { target = normalizeUrl(url) } catch { /* Keep the generic login window. */ }
  if ((login || verify) && target && channelsShareUrl(target)) target = YUANBAO_LOGIN
  if (denied) return { status: 'error', message: denied.message, wall: denied.wall, loginUrl: denied.wall === 'encrypted' ? undefined : target }
  // The message alone: String(error) would put JavaScript's 'Error: ' in front of what the user reads.
  const message = error instanceof Error ? error.message : String(error)
  return { status: login || verify ? 'needs-login' : 'error', message: redact(message), wall: login ? 'login' : undefined, verify: verify || undefined, loginUrl: login || verify ? target : undefined }
}

export class Controller {
  private links = new ResumeLinks(safeStorage)
  private store = new Store(app.getPath('userData'), app.getPath('downloads'), 'zh', this.links)
  private engine = new Engine(app.getAppPath(), process.resourcesPath, app.isPackaged, () => this.store.data.settings.locale)
  private browser = new EmbeddedBrowser(() => this.store.data.settings.locale)
  private videoPreview = new VideoPreview(this.browser, app.getPath('userData'), () => this.engine.ffmpeg)
  // Both go through the browser's own session: an image or a direct file has to be fetched by the same
  // visitor, with the same cookies and headers, that the parse was made by.
  private parser = new Parser(this.engine, this.browser, (url, init) => this.browser.fetch(url, init),
    (url, method, signal) => this.browser.redirect(url, method, signal))
  private plan?: ParsePlan
  private previewing?: ClientState['preview']
  private parsing?: { address: string; controller: AbortController }
  private parseState: ClientState['parse'] = { status: 'idle' }
  private pendingChannels?: string
  private revision = 0
  private stopping = false
  private tools: ClientState['tools'] = { engine: { available: false, version: '' }, ffmpeg: { available: false, version: '' } }
  private nativeNotifications = new NativeNotifications()
  private queue = new Queue(this.store, this.engine, (url, init) => this.browser.fetch(url, init), async (job, signal) => {
    const plan = await this.parser.parse(job.url, undefined, signal, {
      browserOnly: job.method === 'browser', single: true, sharedVideo: true, fresh: true,
    })
    if (plan.loadFormats) await this.readTiers(plan, signal)
    return plan
  }, () => this.emit(), job => {
    if (this.store.data.settings.notifications) {
      void this.nativeNotifications.show({ title: i18n.t('desktop:notificationCompleted'), body: job.title },
        () => this.activateWindow?.()).catch(() => {})
    }
  }, file => shell.trashItem(file))

  constructor(private window: () => BrowserWindow | null, private activateWindow?: () => void) {
    const settings = this.store.data.settings
    Object.assign(settings, { workMode: 'download', allowControl: false, kernelAutoUpdate: false, subscriptionAutomatic: false })
    setLocale(settings.locale)
    setVerbose(settings.verboseLogging)
  }

  // No filesystem lookups or full-history IPC on the 250 ms progress path.
  state(): DesktopState {
    const job = this.queue.visibleJob
    return {
      revision: ++this.revision,
      historyCount: this.store.data.history.length,
      settings: this.store.data.settings,
      jobs: job ? [{
        id: job.id, title: job.title, status: job.status, progress: job.progress, wall: job.wall,
        error: job.error && redact(job.error), files: job.status === 'completed' ? filesFor(job) : [],
        retryAt: this.queue.retryAt(job.id), cleaning: this.queue.isCleaning(job.id),
      }] : [],
      tools: this.tools, parse: this.parseState, preview: this.previewing,
    }
  }

  private emit(): void {
    const win = this.window()
    if (!this.stopping && win && !win.isDestroyed()) win.webContents.send('desktop:state', this.state())
  }

  private remember(plan: ParsePlan): void {
    if (!this.store.data.settings.keepHistory) return
    const { url, title, platform, items } = plan.result
    const entry = historyRecord({ url, title, platform, count: items.length, parsedAt: new Date().toISOString() })
    if (!entry) return
    this.store.data.history = [entry, ...this.store.data.history.filter(held => held.url !== entry.url)].slice(0, 50)
    this.store.save()
  }

  private async readTiers(plan: ParsePlan, signal: AbortSignal): Promise<void> {
    if (!plan.loadFormats) return
    const raw = await plan.loadFormats(signal)
    signal.throwIfAborted()
    const sample = mediaResult(raw, plan.result.url, plan.result.method).items[0]
    const item = plan.result.items.find(item => item.id === plan.sampleItemId)
    if (!item || !sample) return
    item.formats = sample.formats
    item.audioFormats = sample.audioFormats
    const source = plan.sources.get(item.id)
    if (source?.kind === 'engine' && raw.extractor === 'bilibili-api') source.resolvedInfo = raw
  }

  private clearPreview(): void {
    this.previewing = undefined
    this.videoPreview.close()
  }
  private async previewSource(plan: ParsePlan, itemId: string, signal: AbortSignal): Promise<DownloadSource> {
    const item = plan.catalog.get(itemId)
    const source = plan.sources.get(itemId)
    if (item?.kind !== 'video' || item.wall || !source || source.kind === 'collection') throw new Error('当前视频暂时无法预览。')
    if (source.kind === 'http' || source.resolvedInfo || source.request.info) return source
    if (plan.sampleItemId === itemId && plan.loadFormats) {
      const raw = await plan.loadFormats(signal)
      if (raw.formats?.length) return { ...source, resolvedInfo: raw }
    }
    const page = source.request.url || item.url
    if (!page) throw new Error('当前视频暂时无法预览。')
    const address = new URL(page)
    if (source.request.entry && /(^|\.)bilibili\.com$/i.test(address.hostname)) address.searchParams.set('p', String(source.request.entry))
    const resolved = await this.parser.parse(address.href, undefined, signal, { single: true, reuse: true })
    const videos = resolved.result.items.filter(entry => entry.kind === 'video')
    const match = videos.find(entry => entry.url === address.href || (item.mediaId && entry.mediaId === item.mediaId)) || (videos.length === 1 ? videos[0] : undefined)
    const found = match && resolved.sources.get(match.id)
    if (!found) throw new Error('当前视频没有可用的预览源。')
    return found
  }

  async restoreTasks(): Promise<void> { await this.store.restoreLinks() }

  async initialize(): Promise<void> {
    // Check bundled tools on demand. Starting a frozen Python process just to
    // display the window competes with the user's first parse.
    this.queue.pump()
    await clearStalePreviews(app.getPath('userData'))
  }

  private cancelParse(): void {
    this.clearPreview()
    this.parsing?.controller.abort()
    this.parsing = undefined
    this.plan?.formatController?.abort()
    this.plan = undefined
    this.pendingChannels = undefined
    this.parseState = { status: 'idle' }
  }

  private async parse(url: string): Promise<void> {
    let address: string
    try { address = normalizeUrl(url) } catch (error) {
      this.cancelParse()
      this.parseState = refusal(error, url)
      return
    }
    if (this.parsing?.address === address) return
    this.cancelParse()
    const controller = new AbortController()
    this.parsing = { address, controller }
    this.parseState = { status: 'parsing' }
    this.emit()
    try {
      const plan = await this.parser.parse(address, undefined, controller.signal, { single: true, sharedVideo: true })
      if (plan.loadFormats) await this.readTiers(plan, controller.signal)
      controller.signal.throwIfAborted()
      this.remember(plan)
      this.plan = plan
      this.parseState = { status: 'idle', result: plan.result }
    } catch (error) {
      if (controller.signal.aborted) return
      log.error('解析失败', error)
      this.parseState = refusal(error, address)
      if (this.parseState.loginUrl === YUANBAO_LOGIN) this.pendingChannels = address
    } finally {
      if (this.parsing?.controller === controller) this.parsing = undefined
    }
  }

  private async afterLogin(): Promise<void> {
    if (this.stopping) return
    this.parser.invalidate()
    const url = this.pendingChannels
    if (url) {
      this.pendingChannels = undefined
      await this.parse(url)
      this.emit()
    }
  }

  private async checkTools(): Promise<void> {
    await Promise.allSettled([
      (async () => { try { const version = await this.engine.request<{ version: string }>({ operation: 'version' }); this.tools.engine = { available: true, version: version.version } } catch (error) { log.warn('解析引擎不可用', error); this.tools.engine = { available: false, version: '', error: redact(String(error)) } } })(),
      (async () => { try { const { stdout } = await promisify(execFile)(this.engine.ffmpeg, ['-version'], { timeout: 10_000, windowsHide: true }); this.tools.ffmpeg = { available: true, version: stdout.split('\n')[0] } } catch (error) { log.warn('FFmpeg 不可用', error); this.tools.ffmpeg = { available: false, version: '', error: redact(String(error)) } } })(),
    ])
  }

  private async download(raw: unknown): Promise<number> {
    const { resultId, itemIds, format, kinds } = commandSchemas['media:download'].parse(raw)
    const plan = this.plan
    if (!plan || plan.result.id !== resultId) throw new Error(i18n.t('desktop:errors.parseExpired'))
    const item = plan.catalog.get(itemIds[0])
    if (itemIds.length !== 1 || item?.kind !== 'video' || kinds.length !== 1 || kinds[0] !== 'video') {
      throw new Error(i18n.t('desktop:errors.selectionMissing'))
    }
    if (item.wall === 'purchase') throw new Error(i18n.t('desktop:errors.needsPurchase'))
    if (item.wall === 'encrypted') throw new Error('加密视频无法下载。')
    if (!item.formats.some(entry => entry.id === format && !entry.audioOnly)) throw new Error(i18n.t('desktop:errors.qualityExpired'))
    await this.links.prepare(plan.result.url)
    if (this.plan !== plan || this.stopping) throw new Error(i18n.t('desktop:errors.parseExpired'))
    const current = this.queue.visibleJob
    if (current && this.queue.active(current)) return 0
    return this.queue.enqueue(plan, [item], format, false, false, [], { strictFormat: true, includeSubtitles: false })
  }

  private async jobAction(raw: unknown): Promise<void> {
    const { id, action } = commandSchemas['jobs:action'].parse(raw)
    const job = this.queue.visibleJob
    if (!job || job.id !== id) throw new Error(i18n.t('queue:errors.jobNotFound'))
    if (action === 'cancel' || action === 'retry' || action === 'resume' || action === 'pause') {
      this.queue.action(id, action)
      return
    }
    if (action !== 'reveal') throw new Error(i18n.t('desktop:errors.unsupportedCommand'))
    const file = filesFor(job)[0]
    if (!file || job.status !== 'completed' || path.dirname(path.resolve(file)) !== path.resolve(job.directory)
      || !await stat(file).then(info => info.isFile(), () => false)) throw new Error(i18n.t('desktop:errors.noCompletedFile'))
    shell.showItemInFolder(file)
  }

  async command(name: unknown, raw: unknown): Promise<DesktopReply> {
    try {
      if (this.stopping) throw new Error(i18n.t('desktop:errors.quitting'))
      switch (name) {
        case 'state:get': break
        case 'history:toggle':
        case 'history:clear': {
          const oldHistory = this.store.data.history
          const oldChoice = this.store.data.settings.keepHistory
          if (name === 'history:clear') {
            commandSchemas['history:clear'].parse(raw)
            this.store.data.history = []
          } else this.store.data.settings.keepHistory = commandSchemas['history:toggle'].parse(raw).enabled
          try { this.store.save() } catch (error) {
            this.store.data.settings.keepHistory = oldChoice
            this.store.data.history = oldHistory
            throw error
          }
          break
        }
        case 'clipboard:read': {
          const clipboardText = await clipboard.readText()
          if (clipboardText.length > 8192) throw new Error('文案过长，请只复制一个视频地址。')
          return { ok: true, state: this.state(), clipboardText }
        }
        case 'tools:check': await this.checkTools(); break
        case 'browser:login': {
          const { url } = commandSchemas['browser:login'].parse(raw)
          if (!this.parseState.loginUrl || url !== this.parseState.loginUrl) throw new Error(i18n.t('desktop:errors.parseExpired'))
          this.browser.openLogin(url, () => void this.afterLogin())
          break
        }
        case 'media:cancel': this.cancelParse(); break
        case 'media:parse': await this.parse(commandSchemas['media:parse'].parse(raw).url); break
        case 'media:download': {
          const added = await this.download(raw)
          return { ok: true, state: this.state(), added }
        }
        case 'media:preview': {
          const { resultId, itemId } = commandSchemas['media:preview'].parse(raw)
          const plan = this.plan
          const item = plan?.catalog.get(itemId)
          if (!plan || plan.result.id !== resultId || !item) throw new Error(i18n.t('desktop:errors.parseExpired'))
          const preparing: NonNullable<ClientState['preview']> = { itemId, title: item.title, status: 'loading' }
          this.previewing = preparing
          this.emit()
          try {
            const media = await this.videoPreview.open(signal => this.previewSource(plan, itemId, signal), plan.result.platform)
            if (this.previewing === preparing) this.previewing = { ...preparing, status: 'ready', ...media }
          } catch (error) {
            if (this.previewing === preparing) {
              this.videoPreview.close()
              const message = error instanceof Error ? error.message : String(error)
              log.warn(`预览失败 ${plan.result.platform}：${message.replace(/https?:\/\/[^\s"'<>]+/gi, '[媒体地址]').slice(0, 400)}`)
              this.previewing = { ...preparing, status: 'error', message: '当前视频暂时无法预览，可以重试或直接下载。' }
            }
          }
          break
        }
        case 'preview:close': this.clearPreview(); break
        case 'settings:directory': {
          const settings = this.store.data.settings
          const result = await dialog.showOpenDialog(this.window()!, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.downloadDirectory })
          if (!result.canceled && result.filePaths[0]) {
            const previous = settings.downloadDirectory
            settings.downloadDirectory = result.filePaths[0]
            try { this.store.save() } catch (error) { settings.downloadDirectory = previous; throw error }
          }
          break
        }
        case 'jobs:action': await this.jobAction(raw); break
        default: throw new Error(i18n.t('desktop:errors.unsupportedCommand'))
      }
      return { ok: true, state: this.state() }
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error))
      log.error(`${String(name)}：${message}`)
      this.emit()
      return { ok: false, message }
    }
  }

  previewResponse(id: string, request: Request): Promise<Response> { return this.videoPreview.response(id, request) }
  async stop(): Promise<void> {
    this.stopping = true
    this.nativeNotifications.stop()
    this.cancelParse()
    const drained = [this.queue.stop(), this.videoPreview.stop()]
    this.browser.close()
    await Promise.allSettled(drained)
  }
}
