import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { EmbeddedBrowser } from './browser'
import type { Cookie, Engine } from './engine'
import { fetchWithCookies } from './http-download'
import { logger } from './log'
import type { RawInfo } from './media'
import type { DownloadSource } from './parser'

type Format = NonNullable<RawInfo['formats']>[number] & { http_headers?: Record<string, string> }
type Source = { url: string; headers: Record<string, string>; cookies: Cookie[]; allowed: RegExp }
type Resource = { remote: Source } | { file: string }
type PreviewMedia = { url: string; clip: boolean }
type Operation = { id: string; controller: AbortController; resource?: Resource; task?: Promise<PreviewMedia>; directory?: string }

const log = logger('preview')
const RANGE = /^bytes=(\d*)-(\d*)$/
const TIMEOUT = 55_000
const MAX_VIDEO_BYTES = 12 * 1024 * 1024
const MAX_AUDIO_BYTES = 3 * 1024 * 1024

const hosts: Record<string, RegExp> = {
  bilibili: /(^|\.)(bilibili\.com|bilivideo\.(com|cn)|hdslb\.com|biliapi\.net|acgvideo\.com)$/i,
  抖音: /(^|\.)(douyin\.com|iesdouyin\.com|douyinvod\.com|douyincdn\.com|douyincdn\.cn|amemv\.com|bytecdn\.cn|bytevcloud\.com|bytedance\.com|snssdk\.com|pstatp\.com)$/i,
  小红书: /(^|\.)(xiaohongshu\.com|xhscdn\.com|xhscdn\.net|xhslink\.(com|cn))$/i,
  微信视频号: /(^|\.)(qq\.com|qpic\.cn|gtimg\.com)$/i,
}

function remoteAddress(address: string, allowed: RegExp): URL {
  const url = new URL(address)
  const knownBiliPort = allowed === hosts.bilibili && /(^|\.)mcdn\.bilivideo\.cn$/i.test(url.hostname) && url.port === '8082'
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && !knownBiliPort) || !allowed.test(url.hostname)) throw new Error('视频来源不受支持。')
  return url
}

function sourceAddress(address: string, allowed: RegExp): string {
  const url = new URL(address)
  // Some Xiaohongshu metadata still lists HTTP, while its media hosts serve the same URLs over TLS.
  if (allowed === hosts['小红书'] && url.protocol === 'http:' && !url.port && /(^|\.)xhscdn\.com$/i.test(url.hostname)) url.protocol = 'https:'
  return remoteAddress(url.href, allowed).href
}

function playable(format: Format, allowed: RegExp): boolean {
  if (!format.url || format.has_drm || (format.fragments?.length || 0) > 1
      || /m3u8|dash_segments/i.test(format.protocol || '')
      || /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(format.url)) return false
  try { sourceAddress(format.url, allowed); return true } catch { return false }
}

const h264 = (codec = '') => /^(avc[13]|h264)/i.test(codec)
const aac = (codec = '') => /^(mp4a|aac)/i.test(codec)
const dimension = (format: Format) => format.width && format.height ? Math.min(format.width, format.height) : format.height || 0
const codecRank = (format: Format) => h264(format.vcodec) ? 0 : !format.vcodec ? 1 : 2
const smaller = (first: Format, second: Format) => codecRank(first) - codecRank(second)
  || (dimension(first) || 720) - (dimension(second) || 720)
  || (first.tbr || 0) - (second.tbr || 0)

function safeHeaders(headers: Record<string, string> | undefined, stream: Format | undefined, allowed: RegExp): Record<string, string> {
  const combined = new Headers(headers)
  for (const [name, value] of Object.entries(stream?.http_headers || {})) {
    if (/^(referer|user-agent|origin)$/i.test(name) && typeof value === 'string') combined.set(name, value)
  }
  const result: Record<string, string> = {}
  const agent = combined.get('user-agent')
  if (agent) result['User-Agent'] = agent
  for (const name of ['referer', 'origin']) {
    const value = combined.get(name)
    if (value) {
      try { result[name] = remoteAddress(value, allowed).href } catch { /* Never forward unrelated origins. */ }
    }
  }
  return result
}

function streamChoices(source: DownloadSource, platform: string): { video: Source; audio?: Source; transcode?: boolean } {
  const allowed = hosts[platform.toLowerCase()] || hosts[platform]
  if (!allowed || source.kind === 'collection') throw new Error('当前视频暂时无法预览。')
  if (source.kind === 'http') {
    return { video: { url: sourceAddress(source.url, allowed), headers: safeHeaders(source.headers, undefined, allowed), cookies: source.cookies, allowed } }
  }
  const info = source.resolvedInfo ?? source.request.info
  const formats: Format[] = info?.formats?.length ? info.formats : info?.url && info.ext ? [{ url: info.url, ext: info.ext, format_id: 'file' }] : []
  const usable = formats.filter(format => playable(format, allowed))
  const videoFormats = usable.filter(format => format.vcodec !== 'none' && /^(mp4|m4v)$/i.test(format.ext || '')).sort(smaller)
  const progressive = videoFormats.find(format => format.acodec !== 'none' && codecRank(format) < 2)
  const video = progressive ?? videoFormats[0]
  if (!video?.url) throw new Error('当前视频没有可用的 MP4 预览源。')
  const endpoint = (format: Format): Source => ({
    url: sourceAddress(format.url!, allowed), headers: safeHeaders(source.request.headers, format, allowed), cookies: source.request.cookies || [], allowed,
  })
  const audio = video.acodec === 'none' ? usable.find(format => format.vcodec === 'none' && aac(format.acodec)) : undefined
  const transcode = codecRank(video) === 2
  return { video: endpoint(video), ...(audio ? { audio: endpoint(audio) } : {}), transcode }
}

async function localFileResponse(file: string, request: Request, signal: AbortSignal): Promise<Response> {
  const { size } = await stat(file)
  const range = request.headers.get('range')
  const match = range?.match(RANGE)
  let start = 0
  let end = size - 1
  if (range) {
    if (match?.[1]) start = Number(match[1])
    else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
    if (match?.[1] && match[2]) end = Math.min(end, Number(match[2]))
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } })
    }
  }
  const headers = new Headers({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Cache-Control': 'no-store' })
  if (range) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
  const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file, { start, end, signal })) as ReadableStream<Uint8Array>
  return new Response(body, { status: range ? 206 : 200, headers })
}

export class VideoPreview {
  private active?: Operation
  private pending = new Set<Promise<unknown>>()

  constructor(private browser: EmbeddedBrowser, private directory: string, private engine: Engine) {}

  private async fetch(source: Source, method: 'GET' | 'HEAD', signal: AbortSignal, range?: string): Promise<Response> {
    const headers = new Headers(source.headers)
    if (range) headers.set('Range', range)
    const response = await fetchWithCookies(async (address, init) => {
      remoteAddress(address, source.allowed)
      try {
        const request = { ...init, credentials: 'omit' as const }
        const exactReferrer = source.allowed === hosts.bilibili || source.allowed === hosts['抖音']
        return await (exactReferrer ? this.browser.fetchPreview(address, request) : this.browser.fetch(address, request))
      }
      catch (error) {
        signal.throwIfAborted()
        // Electron session.fetch can report a manual redirect as an aborted request.
        // Ask for the Location without following it, then let the same allowlist validate the hop.
        const target = await this.browser.redirect(address, method, signal)
        if (target) return new Response(null, { status: 302, headers: { Location: target } })
        throw error
      }
    }, source.url, source.cookies, { method, headers, signal })
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim() || ''
    if (!response.ok || (type && !/^(?:video\/(?:mp4|x-m4v)|audio\/(?:mp4|x-m4a|aac)|application\/octet-stream)$/i.test(type))) {
      await response.body?.cancel().catch(() => {})
      const mime = type.match(/^[\w.+-]+\/[\w.+-]+$/)?.[0] || '未知'
      log.warn(`${new URL(source.url).hostname} 预览请求返回 HTTP ${response.status}，内容类型 ${mime}`)
      throw new Error(`预览请求返回 HTTP ${response.status}，内容类型 ${mime}`)
    }
    return response
  }

  private async prefix(source: Source, destination: string, limit: number, signal: AbortSignal): Promise<void> {
    const response = await this.fetch(source, 'GET', signal, 'bytes=0-' + (limit - 1))
    const reader = response.body?.getReader()
    if (!reader) throw new Error('预览源没有媒体数据。')
    async function* bounded() {
      let remaining = limit
      try {
        while (remaining > 0) {
          const { value, done } = await reader!.read()
          if (done) break
          const bytes = value.subarray(0, remaining)
          remaining -= bytes.length
          yield bytes
        }
      } finally { await reader!.cancel().catch(() => {}) }
    }
    await pipeline(Readable.from(bounded()), createWriteStream(destination, { mode: 0o600 }), { signal })
  }

  private async mux(operation: Operation, video: Source, audio: Source | undefined, transcode: boolean, signal: AbortSignal): Promise<string> {
    const directory = await mkdtemp(path.join(this.directory, 'preview-'))
    operation.directory = directory
    const picture = path.join(directory, 'video.mp4')
    const sound = path.join(directory, 'audio.m4a')
    const output = path.join(directory, 'preview.mp4')
    // Read at most a small prefix of each track through the session. FFmpeg only sees local paths,
    // so redirects, signed URLs and credentials never escape the validated fetch.
    const staged = await Promise.allSettled([
      this.prefix(video, picture, MAX_VIDEO_BYTES, signal),
      ...(audio ? [this.prefix(audio, sound, MAX_AUDIO_BYTES, signal)] : []),
    ])
    const failed = staged.find(task => task.status === 'rejected')
    if (failed) throw failed.reason
    signal.throwIfAborted()
    await this.engine.request({ operation: 'preview-files', output: directory, split: Boolean(audio), transcode }, signal)
    if ((await stat(output)).size < 1_024) throw new Error('没有可播放的预览片段。')
    return output
  }

  open(source: (signal: AbortSignal) => Promise<DownloadSource>, platform: string): Promise<PreviewMedia> {
    this.close()
    const operation: Operation = { id: randomUUID(), controller: new AbortController() }
    this.active = operation
    const signal = AbortSignal.any([operation.controller.signal, AbortSignal.timeout(TIMEOUT)])
    const task = (async () => {
      const found = await source(signal)
      signal.throwIfAborted()
      const info = found.kind === 'engine' ? found.resolvedInfo ?? found.request.info : undefined
      if (found.kind === 'engine' && info?.extractor === 'rust') {
        const format = info.formats?.filter(f => f.vcodec !== 'none' && !f.has_drm)
          .sort((a, b) => dimension(a) - dimension(b))[0]
        if (!format) throw new Error('视频没有可播放的档位。')
        const directory = await mkdtemp(path.join(this.directory, 'preview-'))
        operation.directory = directory
        await this.engine.request({ ...found.request, operation: 'preview', info, format: format.format_id, output: directory }, signal)
        signal.throwIfAborted()
        operation.resource = { file: path.join(directory, 'preview.mp4') }
        return { url: 'galaxy-media://preview/' + operation.id, clip: true }
      }
      const selected = streamChoices(found, platform)
      signal.throwIfAborted()
      operation.resource = selected.audio || selected.transcode
        ? { file: await this.mux(operation, selected.video, selected.audio, Boolean(selected.transcode), signal) }
        : { remote: selected.video }
      signal.throwIfAborted()
      return { url: 'galaxy-media://preview/' + operation.id, clip: 'file' in operation.resource }
    })()
    operation.task = task
    return task
  }

  async response(id: string, request: Request): Promise<Response> {
    const operation = this.active
    if (!operation || operation.id !== id || !operation.resource) return new Response(null, { status: 404 })
    const signal = AbortSignal.any([operation.controller.signal, request.signal])
    if ('file' in operation.resource) return localFileResponse(operation.resource.file, request, signal)
    const range = request.headers.get('range')
    if (range && (!RANGE.test(range) || range === 'bytes=-')) return new Response(null, { status: 416 })
    const response = await this.fetch(operation.resource.remote, request.method === 'HEAD' ? 'HEAD' : 'GET', signal, range || undefined)
    const headers = new Headers({ 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' })
    for (const name of ['accept-ranges', 'content-length', 'content-range']) {
      const value = response.headers.get(name)
      if (value) headers.set(name, value)
    }
    return new Response(request.method === 'HEAD' ? null : response.body, { status: response.status, headers })
  }

  close(): void {
    const operation = this.active
    this.active = undefined
    if (!operation) return
    operation.controller.abort()
    const cleanup = (operation.task || Promise.resolve()).catch(() => {}).then(async () => {
      const directory = operation.directory
      if (directory && path.dirname(directory) === this.directory && path.basename(directory).startsWith('preview-')) {
        await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch(() => {})
      }
    })
    this.pending.add(cleanup)
    void cleanup.then(() => this.pending.delete(cleanup))
  }

  async stop(): Promise<void> {
    this.close()
    await Promise.allSettled(this.pending)
  }
}
