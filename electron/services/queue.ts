import { randomUUID } from 'node:crypto'
import { copyFile, link, readdir, rm, rmdir, stat } from 'node:fs/promises'
import { constants, mkdirSync } from 'node:fs'
import path from 'node:path'
import type { Job, MediaItem, Settings } from '../../shared/contracts'
import { Store } from './store'
import { asAccessDenied } from './access'
import { LoginRequired, VerificationRequired } from './login'
import { Engine, EngineProtocolError, redact, type EngineEvent, type EngineRequest } from './engine'
import { downloadHttp, isFileFailure, type Fetcher } from './http-download'
import { checkCover } from './cover'
import { logger } from './log'
import type { ParsePlan } from './parser'
import { i18n } from '../../shared/i18n'
import { filenameSegment as filename, mediaFilename } from '../../shared/filenames'
import { clearCancelledFiles } from './temporary-files'
import { knownWatermarkedUrl } from './media'

const log = logger('queue')
type ProcessingOptions = Partial<Pick<Settings, 'subtitles' | 'subtitleLanguage' | 'outputFormat' | 'outputResolution' | 'audioFormat'>> & { audioLanguage?: string; includeSubtitles?: boolean; strictFormat?: boolean }
class UnavailableVideoFormat extends Error {}

// Adapted from src/utils/string-utils.ts without the remote image proxy imports.
// Cut by bytes, not characters: filesystems cap a name at 255 bytes and a Chinese character is three
// of them, so 100 characters of a 抖音 caption was already 300 (measured 2026-09-23: "File name too
// long" on every episode of a 短剧 whose caption is its synopsis). 150 leaves room for the id, the date
// and whatever the engine appends - '.part', '.f137', a subtitle language, the extension.
// The name every file of a job is built from, which is the stem the engine is given. Shared with the
// removal path, because a job that never finished has files on disk that its own record never learnt
// about: the part file it was still writing, and the separate video and audio it had got as far as.
function stemOf(job: Job): string {
  if (job.namingVersion === 2) return path.join(job.directory, '.galaxy', job.id, 'media')
  // Saved tasks must reproduce the old byte/character limits and cleaning exactly, even for an
  // ASCII title longer than 100 characters. The new policy applies only to new tasks.
  const legacyFilename = (title: string) => {
    let name = ''
    // eslint-disable-next-line no-control-regex -- Preserve the historical Windows filename policy.
    for (const char of Array.from(title.replace(/[<>:"/\\|?*\x00-\x1f%]/g, '_').trim()).slice(0, 100)) {
      if (Buffer.byteLength(name + char) > 150) break
      name += char
    }
    return name.trim() || 'media'
  }
  const id = job.id.slice(0, 8)
  const name = job.filenameTemplate === 'id-title' ? `${id}-${legacyFilename(job.title)}`
    : job.filenameTemplate === 'date-title-id' ? `${job.createdAt.slice(0, 10)}-${legacyFilename(job.title)}-${id}`
    : `${legacyFilename(job.title)}-${id}`
  const custom = job.customFilenameTemplate?.replace(/\{(title|id|channel|artist|date)\}/g, (_, key: string) => ({ title: job.title, id, channel: job.channel || job.author || 'Unknown', artist: job.artist || job.author || 'Unknown', date: job.createdAt.slice(0, 10) })[key] || '')
  const customName = custom ? legacyFilename(custom) : undefined
  return path.join(job.directory, customName ? customName.includes(id) ? customName : `${customName}-${id}` : name)
}

// Where a job's files land. A collection or a multi-part video is one thing split into files, so its
// parts are kept together under a directory named after it - the same cleaning the filenames get, since
// the name comes from the same place. Stacked under the platform's directory rather than beside it, so
// both settings on gives '<下载目录>/<平台>/<合集名>/'. A single work has no collection and keeps to the
// directory it always used.
export function directoryFor(settings: Settings, plan: ParsePlan, item: MediaItem): string {
  const collection = settings.organizeByCollection
    ? plan.result.groups?.find(group => (group.allItemIds || group.itemIds).includes(item.id))?.directory
    : undefined
  return path.join(settings.downloadDirectory,
    ...(settings.organizeByPlatform ? [filename(plan.result.platform)] : []),
    ...(settings.organizeByChannel && (item.channel || item.author) ? [filename(item.channel || item.author!)] : []),
    ...(collection ? [filename(collection)] : []))
}

// What a job should do about the cover, decided once when it is made. A picture post is skipped both
// ways: its cover is the work itself, so saving one would write the same picture twice, and an image
// file has no cover track to embed anything into.
export function thumbnailsFor(settings: Settings, kind: MediaItem['kind'], audioOnly: boolean): Pick<Job, 'saveThumbnail' | 'embedThumbnail' | 'thumbnailFormat'> {
  if (kind === 'image') return { saveThumbnail: false, embedThumbnail: false }
  return {
    saveThumbnail: settings.workMode === 'edit' ? settings.editSaveThumbnail : settings.saveThumbnail,
    embedThumbnail: settings.workMode === 'edit' && (audioOnly ? settings.embedThumbnailInAudio : settings.embedThumbnailInVideo),
    thumbnailFormat: settings.workMode === 'edit' ? settings.thumbnailFormat : 'original',
  }
}

// Used when the subtitle language setting is left empty. Requesting every language would pull the
// dozens of machine translations YouTube offers for a single video.
const SUBTITLE_LANGUAGES: Record<Settings['locale'], string> = {
  zh: 'zh-Hans,zh-CN,zh,en', en: 'en,zh-Hans,zh-CN,zh',
}

// How long to leave a broken download alone before picking it up again, one wait per attempt. A CDN
// that has just cut a transfer off will cut the next one off too if it arrives immediately - the
// measured failure retried after five seconds three times and was refused each time, then succeeded
// on its own a minute later. Resuming costs almost nothing, so waiting is the cheaper move.
const RESUME_AFTER = [20_000, 60_000]

export class Queue {
  private running = new Map<string, AbortController>()
  private draining = new Map<string, Promise<void>>()
  private prepared = new WeakMap<Job, { plan: ParsePlan; expires: number }>()
  // Breaks waiting to be picked up again, so that stopping or touching a job can call them off.
  private resuming = new Map<string, { timer: NodeJS.Timeout; at: number }>()
  private cleaning = new Map<string, Promise<void>>()
  private stopping = false
  // 'trash' is injected because removing a file is the host's business, not this module's: it keeps
  // electron out of here, which is also what lets the queue be tested without one.
  constructor(private store: Store, private engine: Engine, private fetcher: Fetcher, private resolve: (job: Job, signal: AbortSignal) => Promise<ParsePlan>, private changed: () => void, private completed: (job: Job) => void = () => {}, private trash: (file: string) => Promise<void> = async () => {}) {}
  get jobs(): Job[] { return this.store.data.jobs }
  active(job: Job): boolean {
    return job.status === 'queued' || job.status === 'running' || job.status === 'paused' || this.resuming.has(job.id)
  }

  get visibleJob(): Job | undefined {
    return this.jobs.find(job => job.status === 'running' || job.status === 'queued')
      ?? this.jobs.find(job => this.active(job)) ?? this.jobs[0]
  }

  retryAt(id: string): number | undefined { return this.resuming.get(id)?.at }
  isCleaning(id: string): boolean { return this.cleaning.has(id) }

  // Release file handles first. A paused or failed transfer keeps its checkpoint.
  private scheduleCleanup(job: Job): void {
    if (job.namingVersion !== 2 || this.cleaning.has(job.id)) return
    const task = Promise.resolve(this.draining.get(job.id)).then(async () => {
      if (job.status !== 'cancelled') return
      await clearCancelledFiles(job)
      if (job.status !== 'cancelled') return
      const published = (file: string) => path.dirname(path.resolve(file)) === path.resolve(job.directory)
      job.files = job.files.filter(published)
      job.originalFiles = job.originalFiles?.filter(published)
      job.processedFiles = job.processedFiles?.filter(published)
      job.progress = 0
      job.downloaded = undefined
      job.total = undefined
    }).catch(error => log.warn('Cancelled download cleanup failed', error)).finally(() => {
      this.cleaning.delete(job.id)
      this.persist()
      this.pump()
    })
    this.cleaning.set(job.id, task)
  }

  private async reserveName(job: Job): Promise<void> {
    const desired = mediaFilename({ filenameTemplate: job.filenameTemplate || 'title', customFilenameTemplate: job.customFilenameTemplate || '' }, { ...job, id: job.mediaId || job.itemId })
    const fold = (name: string) => name.normalize('NFC').toLowerCase()
    const base = fold(desired)
    const directory = fold(path.resolve(job.directory))
    const taken = new Set<number>()
    const collect = (name: string, disk: boolean) => {
      const normalized = fold(name)
      if (!normalized.startsWith(base)) return
      const tail = normalized.slice(base.length)
      const match = (disk ? /^(?: \(([1-9]\d*)\))?(?:$|\.|-cover\.)/ : /^(?: \(([1-9]\d*)\))?$/).exec(tail)
      if (match) taken.add(Number(match[1] || 1))
    }
    for (const entry of await readdir(job.directory)) collect(entry, true)
    for (const other of this.jobs) {
      if (other !== job && other.outputName && this.active(other) && fold(path.resolve(other.directory)) === directory) collect(other.outputName, false)
    }
    // One entry can block at most one suffix. Titles like 旅行 and 旅行-上海
    // can never block each other, even if thousands of similar names exist.
    let suffix = 1
    while (suffix <= taken.size && taken.has(suffix)) suffix++
    job.outputName = suffix === 1 ? desired : `${desired} (${suffix})`
  }
  // Downloads and unfinished sidecars stay in the UUID's private directory. Exclusive publication
  // cannot overwrite a user file; exact recorded paths replace the old title-prefix cleanup.
  private async publish(job: Job, work = path.dirname(stemOf(job))): Promise<void> {
    if (job.namingVersion !== 2) return
    // The private UUID directory needs no public name. Reserve once, just before
    // publication, when all the completed files in the destination are known.
    if (!job.files.some(file => path.dirname(path.resolve(file)) === path.resolve(job.directory))) {
      await this.reserveName(job)
    }
    for (const file of [...job.files]) {
      if (path.dirname(path.resolve(file)) !== path.resolve(work)) continue
      const basename = path.basename(file)
      if (!/^media[.-]/.test(basename) || !job.outputName) throw new EngineProtocolError(i18n.t('queue:errors.pathMismatch'))
      const target = path.join(job.directory, `${job.outputName}${basename.slice('media'.length)}`)
      if (!job.files.includes(target)) {
        try { await link(file, target) }
        catch (error) {
          if (['EPERM', 'EXDEV', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code || '')) {
            try { await copyFile(file, target, constants.COPYFILE_EXCL) }
            catch { throw new EngineProtocolError(`${i18n.t('queue:errors.filePublish')}: ${path.basename(target)}`) }
          }
          else throw new EngineProtocolError(`${i18n.t('queue:errors.filePublish')}: ${path.basename(target)}`)
        }
      }
      job.files = [...new Set(job.files.map(saved => saved === file ? target : saved))]
      job.originalFiles = job.originalFiles?.map(saved => saved === file ? target : saved)
      job.processedFiles = job.processedFiles?.map(saved => saved === file ? target : saved)
      this.persist()
    }
    await rm(work, { recursive: true, force: true })
    await rmdir(path.dirname(work)).catch(() => {})
  }
  private log(job: Job, message: string): void {
    // The job's own log is what the window shows; the file keeps it beyond the last 150 lines and beside
    // everything else that happened at the time.
    log.info(`[${job.id.slice(0, 8)} ${job.platform}] ${message}`)
    job.logs = [...job.logs, `${new Date().toLocaleTimeString()} ${redact(message)}`].slice(-150)
  }

  // Queueing the same thing twice downloads it twice, and the two copies then compete for the same
  // CDN: two jobs on one 334 MiB video were measured starving each other down to 22 KiB/s until the
  // edge cut them both off. A job still to finish already covers the request, so it is left to do it.
  // 'audioOnly' belongs in the key: asking for the audio of a video that is downloading right now is
  // the same address and the same item, and only this tells the two apart. The files cannot collide -
  // every stem carries eight characters of the job's own id.
  // A cover is a third thing to want of the same post, told apart the same way.
  private pending(url: string, itemId: string, audioOnly: boolean, coverOnly = false, subtitleOptions?: Pick<Settings, 'subtitles' | 'subtitleLanguage'>, audioLanguage?: string, processing?: Pick<Job, 'workMode' | 'outputFormat' | 'outputResolution' | 'audioFormat'>, pinnedFormat?: string): boolean {
    return this.jobs.some(job => job.url === url && job.itemId === itemId && job.audioOnly === audioOnly && Boolean(job.coverOnly) === coverOnly && this.active(job)
      && (!pinnedFormat || (job.strictFormat && job.format === pinnedFormat))
      && (!audioOnly || job.audioLanguage === audioLanguage)
      && (!processing || job.workMode === processing.workMode && job.outputFormat === processing.outputFormat && job.outputResolution === processing.outputResolution && job.audioFormat === processing.audioFormat)
      && (!subtitleOptions || job.subtitles === subtitleOptions.subtitles && (job.subtitles === 'off' || job.subtitleLanguage === subtitleOptions.subtitleLanguage)))
  }

  // One call, one batch. The batch is only worth naming when it holds more than one task: a single
  // download has nothing to be grouped with and a header above it would be noise.
  // Returns how many tasks it created - anything already on its way is not created again - and puts
  // their ids in 'created' for a caller that wants to follow them.
  enqueue(plan: ParsePlan, items: MediaItem[], format: string, audioOnly: boolean, coverOnly = false, created: string[] = [], subtitleOptions: ProcessingOptions = {}): number {
    const settings = this.store.data.settings
    // Only what has a cover to save, when covers are all that is wanted.
    const wanted = coverOnly ? items.filter(item => item.thumbnail && /^https?:\/\//i.test(item.thumbnail)) : items
    const batchId = wanted.length > 1 ? randomUUID() : undefined
    // Named for what it holds when that is not the media itself, so a video batch and its audio or
    // cover batch beside it in the task list can be told apart.
    const batchTitle = coverOnly ? i18n.t('queue:coverBatch', { title: plan.result.title }) : audioOnly ? i18n.t('queue:audioBatch', { title: plan.result.title }) : plan.result.title
    let added = 0
    for (const item of wanted) {
      const source = plan.sources.get(item.id)
      // Every item of a listing is a post with a page of its own, so the job is made against that page
      // rather than against the listing it was picked from.
      const url = plan.result.listing && source?.kind === 'engine' ? source.request.url! : plan.result.url
      const itemId = plan.result.listing ? '*' : item.id
      const wantsAudio = !coverOnly && item.kind !== 'image' && audioOnly
      const strictFormat = subtitleOptions.strictFormat && !coverOnly && !wantsAudio && item.kind === 'video'
      const offered = item.formats.length ? item.formats : plan.result.formats || []
      const selected = strictFormat ? offered.find(option => format === 'best' ? option.source !== 'watermarked' : option.id === format) : undefined
      if (strictFormat && format === 'best' && offered.length && !selected) throw new UnavailableVideoFormat(i18n.t('queue:errors.watermarkedVideoOnly'))
      const requestedFormat = coverOnly || item.kind === 'image' ? 'best' : selected?.id || format
      const editing = settings.workMode === 'edit' && !coverOnly && item.kind !== 'image'
      const processing = { workMode: settings.workMode, outputFormat: 'original', outputResolution: 'original', audioFormat: 'best' } as const
      const includeSubtitles = editing && (subtitleOptions.includeSubtitles ?? settings.downloadSubtitles)
      const subtitles = includeSubtitles ? 'file' : 'off'
      const subtitleLanguage = subtitleOptions.subtitleLanguage ?? settings.subtitleLanguage
      const audioLanguage = wantsAudio ? subtitleOptions.audioLanguage : undefined
      if (this.pending(url, itemId, wantsAudio, coverOnly, wantsAudio || coverOnly || item.kind === 'image' ? undefined : { subtitles, subtitleLanguage }, audioLanguage, processing, strictFormat ? requestedFormat : undefined)) continue
      const id = randomUUID()
      added += 1; created.push(id)
      const job: Job = {
        id, url, itemId, single: Boolean(plan.result.listing || source?.kind === 'engine' && source.request.info) || undefined, coverOnly: coverOnly || undefined,
        title: item.title, platform: plan.result.platform, method: plan.result.method,
        kind: coverOnly || item.kind === 'image' ? 'image' : audioOnly ? 'audio' : item.kind, thumbnail: item.thumbnail, duration: coverOnly ? undefined : item.duration,
        views: item.views, danmaku: item.danmaku, comments: item.comments, likes: item.likes, author: item.author, authorId: item.authorId, artist: item.artist, channel: item.channel, publishedAt: item.publishedAt,
        format: requestedFormat, audioOnly: wantsAudio, strictFormat: strictFormat || undefined,
        expectedVideo: selected ? { source: selected.source, height: selected.height } : undefined,
        speedLimit: settings.taskSpeedLimit, filenameTemplate: settings.filenameTemplate, videoQuality: settings.workMode === 'edit' ? settings.editVideoQuality : settings.videoQuality, ...processing,
        subtitles, subtitleLanguage, includeSubtitles, deferProcessing: true,
        captionLanguages: settings.captionLanguages, autoTranscribe: editing && settings.autoTranscribe, transcriptionModel: settings.transcriptionModel, transcriptionSpeakers: settings.transcriptionSpeakers,
        embedMetadata: editing && settings.embedMetadata, embedChapters: editing && settings.embedChapters, customFilenameTemplate: settings.customFilenameTemplate,
        audioLanguage,
        subtitleLanguages: settings.subtitleLanguages || SUBTITLE_LANGUAGES[settings.locale], subtitleAutoGenerated: settings.subtitleAutoGenerated, subtitleNormalizeOverlaps: settings.subtitleNormalizeOverlaps,
        ...(coverOnly ? {} : thumbnailsFor(settings, item.kind, wantsAudio)),
        status: 'queued', progress: 0, files: [],
        directory: directoryFor(settings, plan, item),
        batchId, batchTitle: batchId ? batchTitle : undefined,
        createdAt: new Date().toISOString(), logs: [], namingVersion: 2,
      }
      job.mediaId = item.mediaId || item.id
      if (strictFormat && selected && !plan.result.listing && source?.kind === 'engine' && (source.request.info || source.resolvedInfo)) {
        const expires = (plan.resolvedAt ?? 0) + 30_000
        if (expires > Date.now()) this.prepared.set(job, { plan, expires })
      }
      this.jobs.unshift(job)
    }
    if (added) { this.persist(); this.pump() }
    return added
  }
  action(id: string, action: 'pause' | 'resume' | 'retry' | 'cancel'): void {
    const job = this.jobs.find(item => item.id === id)
    if (!job) throw new Error(i18n.t('queue:errors.jobNotFound'))
    if (this.cleaning.has(id)) throw new Error(i18n.t('queue:errors.stopping'))
    // Whatever the user just asked for replaces a wait the client had scheduled for itself.
    this.forget(id)
    if (action === 'pause' || action === 'cancel') {
      if (job.status === 'completed') throw new Error(i18n.t('queue:errors.completedCannotStop'))
      if (job.stage === 'burn') job.burnRestartRequired = true
      job.status = action === 'pause' ? 'paused' : 'cancelled'
      job.speed = undefined; job.eta = undefined; job.processingEta = undefined
      this.running.get(id)?.abort()
      this.prepared.delete(job)
      if (action === 'cancel') this.scheduleCleanup(job)
    } else {
      if (this.running.has(id)) throw new Error(i18n.t('queue:errors.stopping'))
      if (!['paused', 'failed', 'cancelled'].includes(job.status)) throw new Error(i18n.t('queue:errors.cannotRetry'))
      // Asking by hand starts the automatic attempts over: this break is being treated as a new one.
      job.status = 'queued'; job.error = undefined; job.attempts = undefined
    }
    this.log(job, i18n.t(job.burnRestartRequired && (action === 'resume' || action === 'retry') ? 'queue:log.awaitingBurnRestart'
      : `queue:log.${({ pause: 'paused', cancel: 'cancelled', resume: 'awaitingResume', retry: 'awaitingRetry' } as const)[action]}`))
    this.persist(); this.pump()
  }
  // One cover, saved because the user asked for it rather than because a setting said so. It does not
  // go through the engine: the address is already on the job record, which is why this still works
  // after a restart, when the parse that produced it is long gone. Allowed whatever state the job is
  // in - the picture has nothing to do with whether the media finished, and 复制链接 is no stricter.
  async thumbnail(id: string): Promise<void> {
    const job = this.jobs.find(item => item.id === id)
    if (!job) throw new Error(i18n.t('queue:errors.jobNotFound'))
    if (!job.thumbnail || !/^https?:\/\//i.test(job.thumbnail)) throw new Error(i18n.t('queue:errors.noRecordedCover'))
    const extension = /\.(jpe?g|png|webp|gif|bmp)(\?|$)/i.exec(job.thumbnail)?.[1]?.toLowerCase() || 'jpg'
    const thumbnailStem = job.namingVersion === 2 ? path.join(job.directory, '.galaxy', `${job.id}-cover`, 'media') : stemOf(job)
    mkdirSync(path.dirname(thumbnailStem), { recursive: true })
    job.namingStarted = true; this.persist()
    // Beside the job's own files and sharing their stem, so it is cleaned up with them and reads as
    // belonging to this task rather than as a loose picture in the download folder.
    const file = `${thumbnailStem}-cover.${extension === 'jpeg' ? 'jpg' : extension}`
    const saved = await checkCover(await downloadHttp(this.fetcher, job.thumbnail, file, [], {}, AbortSignal.timeout(60_000), () => {}))
    if (!job.files.includes(saved)) job.files.push(saved)
    await this.publish(job, path.dirname(thumbnailStem))
    this.log(job, i18n.t('queue:log.coverSavedByHand'))
    this.persist()
  }

  // A second job for the same post, audio only. The address and the item are the ones this job already
  // resolved, so nothing is re-parsed here: the new job pays for its own extraction when it runs, and
  // a parse that fails - deleted, gated, or changed since - fails as that job's error rather than as a
  // dialog with nothing behind it. The job it was asked on is not touched.
  audio(id: string): void {
    const source = this.jobs.find(item => item.id === id)
    if (!source) throw new Error(i18n.t('queue:errors.jobNotFound'))
    if (source.audioOnly) throw new Error(i18n.t('queue:errors.alreadyAudio'))
    if (source.kind === 'image') throw new Error(i18n.t('queue:errors.imageHasNoAudio'))
    const settings = this.store.data.settings
    const processing = { workMode: settings.workMode, audioFormat: 'best', outputFormat: 'original', outputResolution: 'original' } as const
    if (this.pending(source.url, source.itemId, true, false, undefined, undefined, processing)) throw new Error(i18n.t('queue:errors.audioPending'))
    this.jobs.unshift({
      ...source,
      namingVersion: 2, namingStarted: undefined, outputName: undefined,
      id: randomUUID(), status: 'queued', progress: 0, files: [], logs: [], error: undefined, attempts: undefined,
      speed: undefined, eta: undefined, downloaded: undefined, total: undefined, completedAt: undefined,
      kind: 'audio', audioOnly: true, format: 'best', ...processing,
      originalFiles: [], processedFiles: [], stage: undefined, processingProgress: undefined, processingEta: undefined, burnRestartRequired: undefined, audioLanguage: undefined,
      // An audio file has nowhere to put a subtitle track, and its cover follows the audio setting.
      subtitles: 'off', includeSubtitles: false, deferProcessing: true, autoTranscribe: settings.workMode === 'edit' && settings.autoTranscribe,
      transcriptionModel: settings.transcriptionModel, transcriptionSpeakers: settings.transcriptionSpeakers, captionLanguages: settings.captionLanguages,
      embedMetadata: settings.workMode === 'edit' && settings.embedMetadata, embedChapters: settings.workMode === 'edit' && settings.embedChapters,
      ...thumbnailsFor(settings, source.kind || 'video', true),
      createdAt: new Date().toISOString(),
    })
    this.log(this.jobs[0], i18n.t('queue:log.audioAdded'))
    this.persist(); this.pump()
  }

  // Without a batchId this is the whole list, which is what 开始全部 / 暂停全部 have always been; with
  // one it is that batch. Either way every task keeps its own controls - a batch action is a shortcut
  // for doing the same thing to each of them, not a state the tasks lose their own say in.
  // The other media files of a post that turned out to hold several, each as a task of its own. They
  // join the batch the post came in with, or start one with it - a post that split into nine pictures
  // is a batch by any reading, even when the user only ticked one row.
  private split(source: Job, rest: MediaItem[]): void {
    const batchId = source.batchId || randomUUID()
    if (!source.batchId) { source.batchId = batchId; source.batchTitle = source.batchTitle || source.title }
    for (const item of rest) {
      if (this.pending(source.url, item.id, source.audioOnly, false, !source.audioOnly && source.subtitles && source.subtitleLanguage ? { subtitles: source.subtitles, subtitleLanguage: source.subtitleLanguage } : undefined, source.audioLanguage, source)) continue
      this.jobs.unshift({
        ...source,
        outputName: undefined, namingStarted: undefined,
        id: randomUUID(), itemId: item.id, single: true, title: item.title,
        kind: item.kind === 'image' ? 'image' : source.audioOnly ? 'audio' : item.kind,
        thumbnail: item.thumbnail || source.thumbnail, duration: item.duration,
        // A picture is never an audio conversion and never carries a quality choice.
        audioOnly: item.kind !== 'image' && source.audioOnly, format: item.kind === 'image' ? 'best' : source.format,
        batchId, batchTitle: source.batchTitle || source.title,
        status: 'queued', progress: 0, files: [], originalFiles: [], processedFiles: [], logs: [], error: undefined, attempts: undefined,
        speed: undefined, eta: undefined, downloaded: undefined, total: undefined, completedAt: undefined,
        createdAt: new Date().toISOString(),
      })
      this.jobs[0].mediaId = item.mediaId || item.id
      this.log(this.jobs[0], i18n.t('queue:log.splitItem'))
    }
  }

  async batch(action: 'pause' | 'resume' | 'retry' | 'cancel' | 'remove', batchId?: string, deleteFiles = false): Promise<void> {
    const targets = batchId ? this.jobs.filter(job => job.batchId === batchId) : [...this.jobs]
    if (batchId && !targets.length) throw new Error(i18n.t('queue:errors.batchGone'))
    if (action === 'remove') {
      for (const job of targets) { this.forget(job.id); this.running.get(job.id)?.abort(); job.status = 'cancelled' }
      const removed = new Set(targets.map(job => job.id))
      this.store.data.jobs = this.jobs.filter(job => !removed.has(job.id))
      this.persist()
      if (deleteFiles) await Promise.allSettled(targets.map(job => this.discard(job)))
      return
    }
    // Mutate the entire batch before pumping so pausing cannot start a waiting job.
    for (const job of targets) {
      // Whatever is being asked for replaces a wait the client had scheduled for itself.
      this.forget(job.id)
      if (action === 'pause' && ['queued', 'running'].includes(job.status)) {
        if (job.stage === 'burn') job.burnRestartRequired = true
        job.status = 'paused'; job.speed = undefined; job.eta = undefined; job.processingEta = undefined
        this.running.get(job.id)?.abort(); this.log(job, i18n.t('queue:log.paused'))
      } else if (action === 'cancel' && ['queued', 'running', 'paused'].includes(job.status)) {
        if (job.stage === 'burn') job.burnRestartRequired = true
        job.status = 'cancelled'; job.speed = undefined; job.eta = undefined; job.processingEta = undefined
        this.running.get(job.id)?.abort(); this.log(job, i18n.t('queue:log.cancelled'))
      } else if (action === 'resume' && ['paused', 'failed'].includes(job.status)) {
        job.status = 'queued'; job.error = undefined; this.log(job, i18n.t(job.burnRestartRequired ? 'queue:log.awaitingBurnRestart' : 'queue:log.awaitingResume'))
      } else if (action === 'retry' && ['paused', 'failed', 'cancelled'].includes(job.status)) {
        // Asking by hand starts the automatic attempts over, exactly as it does for one task. A job
        // whose abort has not finished unwinding is queued anyway rather than quietly skipped: pump
        // will not start it while it is still in 'running', and picks it up when that clears.
        job.status = 'queued'; job.error = undefined; job.attempts = undefined; this.log(job, i18n.t(job.burnRestartRequired ? 'queue:log.awaitingBurnRestart' : 'queue:log.awaitingRetry'))
      }
    }
    this.persist(); this.pump()
  }
  limit(id: string, speedLimit: number): void {
    const job = this.jobs.find(item => item.id === id)
    if (!job) throw new Error(i18n.t('queue:errors.jobNotFound'))
    if (job.status === 'running') throw new Error(i18n.t('queue:errors.pauseBeforeLimit'))
    job.speedLimit = speedLimit; this.persist()
  }
  restartActive(): void {
    for (const job of this.jobs) if (job.status === 'running') { job.status = 'queued'; this.running.get(job.id)?.abort(); this.log(job, i18n.t('queue:log.settingsChanged')) }
    this.persist(); this.pump()
  }
  // One record, gone. A job still working is stopped first: asking for it to be removed is asking for
  // it to stop, and leaving it running against a record that no longer exists would strand it.
  async remove(id: string, deleteFiles = false): Promise<void> {
    const job = this.jobs.find(item => item.id === id)
    if (!job) throw new Error(i18n.t('queue:errors.jobNotFound'))
    this.forget(id)
    this.running.get(id)?.abort()
    job.status = 'cancelled'
    this.store.data.jobs = this.jobs.filter(item => item.id !== id)
    this.persist()
    if (deleteFiles) await this.discard(job)
  }

  async clear(deleteFiles = false): Promise<void> {
    const kept = this.jobs.filter(job => this.active(job))
    const dropped = this.jobs.filter(job => !kept.includes(job))
    // A break waiting to be resumed belongs to a job that is about to stop existing.
    for (const job of dropped) this.forget(job.id)
    this.store.data.jobs = kept
    this.persist()
    // The list is cleared either way; the files only when that was asked for as well.
    if (deleteFiles) await Promise.allSettled(dropped.map(job => this.discard(job)))
  }

  // What a removed job left on disk: the files it recorded, plus anything in its own directory that
  // its stem produced. The stem carries eight characters of the job's id, so nothing that did not come
  // from this job can match it, and nothing outside its directory is ever looked at.
  private async discard(job: Job): Promise<void> {
    await this.draining.get(job.id)
    if (job.namingVersion === 2) {
      for (const file of new Set(job.files.filter(file => path.dirname(path.resolve(file)) === path.resolve(job.directory)))) await this.trash(file).catch(() => {})
      await rm(path.dirname(stemOf(job)), { recursive: true, force: true }).catch(() => {})
      await rm(path.join(job.directory, '.galaxy', `${job.id}-cover`), { recursive: true, force: true }).catch(() => {})
      await rmdir(path.join(job.directory, '.galaxy')).catch(() => {})
      if (path.resolve(job.directory) !== path.resolve(this.store.data.settings.downloadDirectory)) await rmdir(job.directory).catch(() => {})
      return
    }
    const stem = path.basename(stemOf(job))
    const found = await readdir(job.directory).catch(() => [] as string[])
    const targets = new Set([...job.files, ...found.filter(entry => entry.startsWith(stem)).map(entry => path.join(job.directory, entry))])
    // Sent to the trash rather than unlinked: the record is gone from the client either way, and a
    // file removed by a checkbox is one a user can still want back.
    for (const file of targets) await this.trash(file).catch(() => {})
    // A collection's own directory goes with its last task, and only then: rmdir refuses a directory
    // that still holds anything, which is exactly the condition wanted. Never the download directory
    // itself, which is the user's and was not made by this client.
    if (path.resolve(job.directory) !== path.resolve(this.store.data.settings.downloadDirectory)) await rmdir(job.directory).catch(() => {})
  }
  private persist(): void { if (!this.stopping) this.store.save(); this.changed() }
  async stop(): Promise<void> {
    this.stopping = true
    for (const id of [...this.resuming.keys()]) this.forget(id)
    for (const [id, controller] of this.running) {
      const job = this.jobs.find(item => item.id === id)
      if (job) {
        if (job.stage === 'burn') job.burnRestartRequired = true
        job.processingEta = undefined
      }
      controller.abort()
    }
    this.store.save()
    await Promise.allSettled([...this.draining.values(), ...this.cleaning.values()])
    this.store.save()
  }
  // A download that broke is picked up again on its own. It is safe to do so because it resumes: the
  // engine keeps the part file and the output path is the same every time, so an attempt costs the
  // bytes still missing rather than the whole file. The job stays 'failed' while it waits, which is
  // shown with a live deadline only while a timer actually exists.
  private resumeLater(job: Job): void {
    const attempt = job.attempts || 0
    const wait = RESUME_AFTER[attempt]
    if (wait === undefined) return
    job.attempts = attempt + 1
    this.forget(job.id)
    const timer = setTimeout(() => {
      if (this.resuming.get(job.id)?.timer !== timer) return
      this.resuming.delete(job.id)
      // Anything the user did in the meantime wins: only a job still sitting where it broke is taken.
      if (this.stopping || job.status !== 'failed') return
      job.status = 'queued'; job.error = undefined
      this.log(job, i18n.t(job.burnRestartRequired ? 'queue:log.autoBurnRestart' : 'queue:log.autoResume')); this.persist(); this.pump()
    }, wait)
    this.resuming.set(job.id, { timer, at: Date.now() + wait })
  }

  private forget(id: string): void {
    const timer = this.resuming.get(id)?.timer
    if (timer) { clearTimeout(timer); this.resuming.delete(id) }
  }

  pump(): void {
    if (this.stopping) return
    for (const job of [...this.jobs].reverse()) {
      if (this.running.size >= this.store.data.settings.concurrency) break
      if (job.status !== 'queued' || this.running.has(job.id) || this.cleaning.has(job.id)) continue
      const controller = new AbortController()
      this.running.set(job.id, controller)
      job.status = 'running'; job.wall = undefined; job.speed = undefined; job.eta = undefined; job.processingEta = undefined; job.stage = 'download'; job.processingProgress = undefined; job.warnings = []
      this.log(job, i18n.t('queue:log.preparing')); this.persist()
      let lastTransfer = Date.now()
      const pulse = setInterval(() => {
        if (job.status === 'running' && job.stage === 'download' && (job.downloaded || 0) > 0 && job.speed !== 0 && Date.now() - lastTransfer >= 5_000) {
          job.speed = 0; job.eta = undefined; this.changed()
        }
      }, 1_000)
      const task = this.execute(job, controller.signal, () => { lastTransfer = Date.now() }).catch(error => {
        if (controller.signal.aborted) return
        // A permission wall is not a broken transfer. Saying which wall it is beats the engine's own
        // wording, and waiting twenty seconds to run into the same wall again helps nobody - the
        // account's entitlement is not going to change while the client counts.
        const denied = asAccessDenied(error)
        if (job.stage === 'burn') job.burnRestartRequired = true
        job.status = 'failed'; job.error = denied ? denied.message : redact(error instanceof Error ? error.message : String(error)); this.log(job, job.error)
        job.wall = denied?.wall ?? (error instanceof LoginRequired ? 'login' : undefined)
        // A protocol or local path failure cannot be repaired by downloading again.
        const localFailure = error instanceof EngineProtocolError || error instanceof UnavailableVideoFormat || isFileFailure(error)
        if (!job.wall && !localFailure && !(error instanceof VerificationRequired)) this.resumeLater(job)
      }).finally(() => { clearInterval(pulse); this.running.delete(job.id); this.draining.delete(job.id); job.speed = undefined; job.eta = undefined; job.processingEta = undefined; this.persist(); this.pump() })
      this.draining.set(job.id, task)
    }
  }
  private async execute(job: Job, signal: AbortSignal, activity: () => void = () => {}): Promise<void> {
    const settings = { ...this.store.data.settings }
    const budget = settings.speedLimit ? settings.speedLimit / settings.concurrency : Infinity
    const rate = Math.min(budget, job.speedLimit || Infinity)
    const speedLimit = Number.isFinite(rate) ? Math.max(1, Math.floor(rate * 1024)) : 0
    // A cover task already holds the one address it needs; the post is not resolved again for it.
    if (job.coverOnly) {
      if (!job.thumbnail || !/^https?:\/\//i.test(job.thumbnail)) throw new Error(i18n.t('queue:errors.noCover'))
      const extension = /\.(jpe?g|png|webp|gif|avif)(\?|$|@)/i.exec(new URL(job.thumbnail).pathname)?.[1]?.toLowerCase().replace('jpeg', 'jpg') || 'jpg'
      mkdirSync(path.dirname(stemOf(job)), { recursive: true })
      job.namingStarted = true; this.persist()
      job.files = [await checkCover(await downloadHttp(this.fetcher, job.thumbnail, `${stemOf(job)}.${extension}`, [], {}, signal, value => { job.progress = value; this.changed() }, { speedLimit, retries: settings.retries, timeout: settings.timeout }))]
      signal.throwIfAborted()
      await this.publish(job)
      signal.throwIfAborted()
      const bytes = (await stat(job.files[0])).size
      job.status = 'completed'; job.progress = 1; job.attempts = undefined
      job.downloaded = bytes; job.total = bytes; job.completedAt = new Date().toISOString()
      this.log(job, i18n.t('queue:log.coverSaved')); this.completed(job)
      return
    }
    const prepared = this.prepared.get(job)
    this.prepared.delete(job)
    const plan = prepared && prepared.expires > Date.now() ? prepared.plan : await this.resolve(job, signal)
    signal.throwIfAborted()
    let items = job.itemId === '*' ? plan.result.items : plan.result.items.filter(item => item.id === job.itemId)
    if (!items.length) throw new Error(i18n.t('queue:errors.contentChanged'))
    // 2.4: one media file, one task. A listing hands over a post, not a file count - a 抖音 图文 holds
    // nine pictures and says so nowhere until it is parsed - so the split can only happen here, the
    // first time anyone knows. This task keeps the first file and hands the rest to tasks of their
    // own, in the same batch, each of which resolves the same post from the parse cache rather than
    // parsing it again. Every one of them is then a row the user can pause, retry or delete.
    if (job.itemId === '*' && items.length > 1) {
      this.split(job, items.slice(1))
      items = [items[0]]
      job.itemId = items[0].id
      job.title = items[0].title
      job.kind = items[0].kind === 'image' ? 'image' : job.audioOnly ? 'audio' : items[0].kind
      job.thumbnail = items[0].thumbnail || job.thumbnail
    }
    const first = items[0]
    job.authorId ||= first.authorId; job.author ||= first.author; job.publishedAt ??= first.publishedAt
    if (job.namingVersion === 2 && !job.namingStarted) job.mediaId = first.mediaId || first.id
    mkdirSync(path.dirname(stemOf(job)), { recursive: true })
    job.namingStarted = true; this.persist()
    const base = stemOf(job)
    let lastProgress = 0
    let completedBytes = 0
    if (job.namingVersion !== 2) { job.files = []; job.originalFiles = []; job.processedFiles = [] }
    else {
      const final = (file: string) => path.dirname(path.resolve(file)) === path.resolve(job.directory)
      job.files = job.files.filter(final); job.originalFiles = job.originalFiles?.filter(final); job.processedFiles = job.processedFiles?.filter(final)
    }
    for (const [index, item] of items.entries()) {
      signal.throwIfAborted()
      const source = plan.sources.get(item.id)
      // A whole collection is expanded before it is queued and is never a task's file.
      if (!source || source.kind === 'collection') throw new Error(i18n.t('queue:errors.contentChanged'))
      const strictFormat = job.strictFormat && item.kind === 'video'
      const selected = (job.audioOnly ? item.audioFormats || [] : item.formats).find(format => format.id === job.format)
      if (strictFormat && job.format !== 'best') {
        const expected = job.expectedVideo
        if (!selected || !/^[\w.-]+$/.test(selected.id)
          || (expected?.height !== undefined && expected.height !== selected.height)
          || (expected?.source !== undefined && expected.source !== selected.source)
          || (selected.source === 'watermarked' && expected?.source !== 'watermarked')) {
          throw new UnavailableVideoFormat(i18n.t('queue:errors.videoFormatChanged'))
        }
      }
      if (strictFormat && job.format === 'best') {
        const address = source.kind === 'engine' ? source.request.url : source.url
        if (address && knownWatermarkedUrl(address)) throw new UnavailableVideoFormat(i18n.t('queue:errors.watermarkedVideoOnly'))
        // The "current" option represents a single observed file. If new formats appear later,
        // ask for a selection instead of allowing an unrestricted "best" to choose another source.
        if (item.formats.length || (source.kind === 'engine' && !source.request.pageUrl)) throw new UnavailableVideoFormat(i18n.t('queue:errors.videoFormatChanged'))
      }
      const stem = `${base}${items.length > 1 ? `-${index + 1}` : ''}`
      const progress = (value: number, stats?: { downloaded: number; total: number; speed?: number; eta?: number }) => {
        job.progress = (index + value) / items.length
        if (stats) { activity(); job.downloaded = completedBytes + stats.downloaded; job.total = items.length === 1 ? stats.total || undefined : undefined; job.speed = stats.speed; job.eta = items.length === 1 ? stats.eta : undefined }
        if (Date.now() - lastProgress > 250 || value === 1) { lastProgress = Date.now(); this.changed() }
      }
      this.log(job, i18n.t('queue:log.fileStart', { index: index + 1, total: items.length }))
      const owns = (file: string) => path.dirname(path.resolve(file)) === path.resolve(path.dirname(stem)) && path.basename(file).startsWith(path.basename(stem))
      const onEvent = (event: EngineEvent) => {
        if (signal.aborted) return
        if (event.kind === 'original') {
          const file = (event.result as { file?: unknown } | undefined)?.file
          if (typeof file === 'string' && owns(file)) {
            job.originalFiles = [...new Set([...(job.originalFiles || []), file])]
            job.files = [...new Set([...job.files, file])]
            this.persist()
          }
        }
        if (event.kind === 'progress') { job.stage = 'download'; progress(event.total ? Math.min(0.99, (event.downloaded || 0) / event.total) : 0, { downloaded: event.downloaded || 0, total: event.total || 0, speed: event.speed, eta: event.eta }) }
        if (event.kind === 'processing') {
          const previousStage = job.stage
          if (['subtitles', 'convert', 'embed', 'burn'].includes(event.status || '')) job.stage = event.status as Job['stage']
          job.processingProgress = event.progress; job.speed = undefined; job.eta = undefined
          job.processingEta = event.eta !== undefined && Number.isFinite(event.eta) && event.eta >= 0 ? event.eta : undefined
          if (previousStage !== job.stage) this.store.save()
          this.changed()
        }
        if (event.kind === 'warning' && event.message) { job.warnings = [...new Set([...(job.warnings || []), redact(event.message)])]; this.log(job, event.message) }
        if (event.kind === 'log' && event.message) this.log(job, event.message)
      }
      const processing: Partial<EngineRequest> = {
        workMode: job.workMode, deferProcessing: job.deferProcessing, includeSubtitles: job.includeSubtitles, captionLanguages: job.captionLanguages, embedMetadata: job.embedMetadata, embedChapters: job.embedChapters, outputFormat: job.outputFormat, outputResolution: job.outputResolution,
        audioOnly: job.audioOnly, audioFormat: job.audioFormat,
        subtitles: job.subtitles, subtitleLanguage: job.subtitleLanguage, subtitleLanguages: job.subtitleLanguages,
        subtitleAutoGenerated: job.subtitleAutoGenerated, subtitleNormalizeOverlaps: job.subtitleNormalizeOverlaps,
        saveThumbnail: job.saveThumbnail, embedThumbnail: job.embedThumbnail, thumbnailFormat: job.thumbnailFormat,
      }
      let request: EngineRequest | undefined
      if (source.kind === 'http' && !(job.audioOnly && item.kind === 'video')) {
        const file = await downloadHttp(this.fetcher, source.url, `${stem}.${source.extension}`, source.cookies, source.headers, signal, progress, { speedLimit, retries: settings.retries, timeout: settings.timeout })
        job.files.push(file)
        if (job.workMode === 'edit' && (!job.deferProcessing || job.embedMetadata || job.embedChapters || job.embedThumbnail) && item.kind !== 'image') {
          job.originalFiles = [...new Set([...(job.originalFiles || []), file])]
          this.persist()
          request = {
            ...processing, operation: 'process', input: file, output: `${stem}.%(ext)s`, cookies: source.cookies, headers: source.headers,
            info: { id: item.id, title: item.title, artist: item.artist || item.author, channel: item.channel || item.author, duration: item.duration, thumbnails: item.thumbnail ? [{ url: item.thumbnail }] : [] },
          }
        }
      } else {
        if (job.format !== 'best' && !selected) this.log(job, i18n.t(job.audioOnly ? 'queue:log.audioTierMissing' : 'queue:log.tierMissing'))
        const height = job.videoQuality && job.videoQuality !== 'best' ? `[height<=${job.videoQuality}]` : ''
        const best = `bv*${height}+ba/b${height}`
        const selectedVideo = selected && strictFormat ? `bv*[format_id="${selected.id}"]` : undefined
        const format = selectedVideo ? `${selectedVideo}+ba/${selectedVideo}`
          : !selected ? best : selected.audioOnly ? job.format : `${job.format}+ba/${job.format}/${best}`
        const origin = source.kind === 'engine'
          ? (selected && source.resolvedInfo && (strictFormat || source.resolvedInfo.extractor_key === 'XiaoHongShu')
            ? { ...source.request, info: source.resolvedInfo } : source.request)
          : { operation: 'download' as const, url: source.url, cookies: source.cookies, headers: source.headers }
        request = { ...origin, ...processing, format, audioFormatId: job.audioOnly ? selected?.id : undefined,
          audioLanguage: job.audioOnly ? job.audioLanguage : undefined, speedLimit, retries: settings.retries, timeout: settings.timeout, output: `${stem}.%(ext)s` }
      }
      if (request) {
        const output = await this.engine.request<{ files: string[]; originalFiles?: string[]; processedFiles?: string[] }>(request, signal, onEvent).catch(error => {
          const reason = String(error)
          const segmented = request.manifest || /\.m3u8(?:[?#]|$)/i.test(request.url || '') ||
            request.info?.formats?.some(format => format.format_id === selected?.id && format.protocol?.includes('m3u8'))
          if (/Invalid HLS fragment \d+/i.test(reason))
            throw new Error('视频片段内容不完整，已停止保存。请稍后重试。')
          if (/fragment \d+ not found|unable to download fragment|giving up after \d+ retries.*fragment/is.test(reason) ||
            (segmented && /giving up after \d+ retries/i.test(reason)))
            throw new Error('部分视频片段未能下载，已保留进度。请稍后重试。')
          if (strictFormat && /requested format is not available/i.test(String(error))) throw new UnavailableVideoFormat(i18n.t('queue:errors.videoFormatChanged'))
          throw error
        })
        if (!output.files.length) throw new Error(i18n.t('queue:errors.noFilesReturned'))
        for (const file of output.files) {
          if (!owns(file)) throw new Error(i18n.t('queue:errors.pathMismatch'))
          if (!(await stat(file)).isFile()) throw new Error(i18n.t('queue:errors.fileMissing'))
        }
        job.files = [...new Set([...job.files, ...output.files])]
        job.originalFiles = [...new Set([...(job.originalFiles || []), ...(output.originalFiles || []).filter(file => output.files.includes(file))])]
        job.processedFiles = [...new Set([...(job.processedFiles || []), ...(output.processedFiles || []).filter(file => output.files.includes(file))])]
      }
      if (strictFormat && job.workMode === 'download' && !job.audioOnly && job.namingVersion === 2) {
        const video = job.files.find(owns)
        if (!video || !/^media[.-]/.test(path.basename(video))) throw new EngineProtocolError(i18n.t('queue:errors.pathMismatch'))
        try { await this.engine.verifyVideo(video, signal) }
        catch {
          signal.throwIfAborted()
          // Drop only this unverified staging file. Otherwise the engine reuses it on every retry.
          await rm(video, { force: true })
          job.files = job.files.filter(file => file !== video)
          throw new UnavailableVideoFormat('没有读到完整的视频轨道，已停止保存。请重新解析或换个清晰度。')
        }
      }
      completedBytes = (await Promise.all(job.files.map(file => stat(file)))).reduce((sum, file) => sum + file.size, 0)
      progress(1)
    }
    signal.throwIfAborted()
    await this.publish(job)
    signal.throwIfAborted()
    completedBytes = (await Promise.all(job.files.map(file => stat(file)))).reduce((sum, file) => sum + file.size, 0)
    job.method = plan.result.method; job.status = 'completed'; job.progress = 1; job.attempts = undefined; job.stage = undefined; job.processingProgress = undefined
    job.processingEta = undefined; job.burnRestartRequired = undefined
    job.downloaded = completedBytes; job.total = completedBytes; job.completedAt = new Date().toISOString()
    this.log(job, i18n.t('queue:log.completed')); this.completed(job)
  }
}
