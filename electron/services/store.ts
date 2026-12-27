import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { settingsSchema, type HistoryEntry, type Settings, type Job } from '../../shared/contracts'
import { historyRecord, type ResumeLinks } from './privacy'

// 'history' arrived after version 1 was already on disk, so it is optional in what is read back.
type StoredState = { version: 1; settings: Settings; jobs: Job[]; history: HistoryEntry[] }

function messages(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

// The app has one main-process writer. Atomic replace is sufficient for this local settings/queue store.
export class Store {
  data: StoredState
  readonly firstRun: boolean
  private file: string
  // 'locale' is the language a first start takes, before anything has been saved: the system's.
  constructor(directory: string, downloadDirectory: string, locale: Settings['locale'] = 'zh', private links?: ResumeLinks) {
    mkdirSync(directory, { recursive: true })
    this.file = path.join(directory, 'state.json')
    this.firstRun = !existsSync(this.file)
    this.data = { version: 1, settings: { ...settingsSchema.parse({}), locale, downloadDirectory }, jobs: [], history: [] }
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as StoredState
      if (saved.version !== 1 || !Array.isArray(saved.jobs)) throw new Error('Unsupported saved state')
      this.data.settings = { ...settingsSchema.parse(saved.settings), downloadDirectory: typeof saved.settings.downloadDirectory === 'string' ? saved.settings.downloadDirectory : downloadDirectory }
      if (['title-id', 'id-title', 'date-title-id'].includes(this.data.settings.filenameTemplate)) this.data.settings.filenameTemplate = this.data.settings.customFilenameTemplate ? 'custom' : 'title'
      if (['author-title', 'author-date-title'].includes(this.data.settings.filenameTemplate)) this.data.settings.filenameTemplate = 'title'
      const history = Array.isArray(saved.history) ? saved.history.map(historyRecord).filter((item): item is HistoryEntry => !!item) : []
      this.data.history = history.filter((item, i) => i === history.findIndex(other => other.url === item.url)).slice(0, 50)
      this.data.jobs = saved.jobs.filter(job => typeof job?.id === 'string' && typeof job.url === 'string').map(job => {
        // Older profile jobs stored a position in the listing; retain the original post instead.
        const profileJob = job.sourceUrl && /^https?:/.test(job.sourceUrl) && /(?:\/user\/(?:profile\/)?|space\.bilibili\.com\/|bilibili\.com\/space\/)/.test(job.url)
        return { ...job, url: profileJob ? job.sourceUrl! : job.url, itemId: profileJob ? '*' : job.itemId, sourceUrl: undefined,
          outputFormat: job.outputFormat || (!job.workMode && (job.subtitles === 'embed' || job.subtitles === 'burn') ? 'mp4' : 'original'), outputResolution: job.outputResolution || 'original',
          workMode: job.workMode || (job.subtitles && job.subtitles !== 'off' || job.audioFormat && job.audioFormat !== 'best' || job.embedThumbnail ? 'edit' : 'download'),
          // Jobs saved before the Chrome CDP route became the client's own browser session.
          method: (job.method as string) === 'chrome' ? 'browser' : job.method,
          kind: job.kind || (job.audioOnly ? 'audio' : 'video'), speed: undefined, eta: undefined,
          logs: messages(job.logs), warnings: job.warnings && messages(job.warnings),
          error: typeof job.error === 'string' ? job.error : undefined,
          processingEta: undefined,
          burnRestartRequired: job.status !== 'completed' && (job.burnRestartRequired || job.stage === 'burn') || undefined,
          status: job.status === 'running' || job.status === 'queued' ? (this.data.settings.resumeOnStart ? 'queued' : 'paused') : job.status }
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        try { renameSync(this.file, `${this.file}.recovery-${Date.now()}`) } catch { /* Preserve startup when the disk is unavailable. */ }
      }
    }
    if (!links) this.save()
  }
  async restoreLinks(): Promise<void> {
    await this.links?.restore(this.data.jobs)
    this.save()
  }
  save(): void {
    const temporary = `${this.file}.tmp`
    const jobs = this.links ? this.links.snapshot(this.data.jobs) : this.data.jobs
    writeFileSync(temporary, JSON.stringify({ ...this.data, jobs }), { mode: 0o600 })
    renameSync(temporary, this.file)
  }
}
