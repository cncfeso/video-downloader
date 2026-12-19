import { randomBytes, randomUUID } from 'node:crypto'
import type { MediaItem, MediaResult } from '../../shared/contracts'
import { i18n } from '../../shared/i18n'
import type { EmbeddedBrowser } from './browser'
import { LoginRequired, VerificationRequired } from './login'
import type { RawInfo } from './media'
import type { DownloadSource, ParsePlan } from './parser'

export const YUANBAO_LOGIN = 'https://yuanbao.tencent.com/'
const YUANBAO_PARSE = `${YUANBAO_LOGIN}api/weixin/get_parse_result`
const CHANNELS_ORIGIN = 'https://channels.weixin.qq.com'
const CHANNELS_PREVIEW = `${CHANNELS_ORIGIN}/finder-preview/pages/feed`

export function channelsShareUrl(address: string): string | undefined {
  const url = URL.parse(address)
  if (!url || url.protocol !== 'https:' || url.host !== 'weixin.qq.com' || url.username || url.password) return
  const id = /^\/sph\/([a-zA-Z0-9_-]{1,128})\/?$/.exec(url.pathname)?.[1]
  if (id) return `${url.origin}/sph/${id}`
}

type YuanbaoResponse = { code?: number | string; msg?: string; message?: string; data?: { playable_url?: string } }
type VideoInfo = { videoUrl?: string; height?: number; width?: number; fileSize?: number }
type FeedResponse = {
  errCode?: number | string; errMsg?: string;
  data?: {
    authorInfo?: { nickname?: string };
    feedInfo?: VideoInfo & { description?: string; coverUrl?: string; createtime?: number; h264VideoInfo?: VideoInfo; h265VideoInfo?: VideoInfo };
  };
}

function mediaUrl(value: unknown): string | undefined {
  const url = typeof value === 'string' && URL.parse(value)
  if (url && url.protocol === 'https:' && !url.username && !url.password && !url.port
    && /(^|\.)(qq\.com|qpic\.cn|qlogo\.cn|gtimg\.com)$/i.test(url.hostname)) return url.href
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

async function probeMp4(browser: EmbeddedBrowser, address: string, referer: string, signal: AbortSignal): Promise<{ size?: number } | undefined> {
  try {
    const response = await browser.fetch(address, {
      headers: { Range: 'bytes=0-31' }, referrer: referer, redirect: 'error', credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    })
    const reader = response.body?.getReader()
    if (!reader) return
    try {
      if (!response.ok) return
      const header = new Uint8Array(12)
      let length = 0
      while (length < header.length) {
        const { value, done } = await reader.read()
        if (done) return
        const bytes = value.subarray(0, header.length - length)
        header.set(bytes, length)
        length += bytes.length
      }
      if (String.fromCharCode(...header.subarray(4, 8)) !== 'ftyp') return
      const total = response.status === 206 ? /\/(\d+)$/.exec(response.headers.get('content-range') || '')?.[1] : response.headers.get('content-length')
      return { size: positive(Number(total)) }
    } finally { await reader.cancel().catch(() => {}) }
  } catch { signal.throwIfAborted() }
}

async function post<T>(browser: EmbeddedBrowser, address: string, origin: string, referer: string, body: object, signal: AbortSignal, yuanbao = false): Promise<T> {
  const response = await browser.fetch(address, {
    method: 'POST', body: JSON.stringify(body), redirect: 'error', credentials: yuanbao ? 'include' : 'omit',
    headers: { Accept: 'application/json, text/plain, */*', 'Content-Type': 'application/json', Origin: origin, Referer: referer, ...(yuanbao ? { 'x-source': 'web' } : {}) },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  }).catch(() => { signal.throwIfAborted(); throw new Error(i18n.t('errors:channels.network')) })
  if (yuanbao && response.status === 401) throw new LoginRequired(i18n.t('errors:channels.login'))
  if (response.status === 403 || response.status === 429) throw new Error(i18n.t('errors:channels.rateLimit'))
  if (!response.ok) throw new Error(i18n.t('errors:channels.network'))
  try { return await response.json() as T }
  catch { signal.throwIfAborted(); throw new Error(i18n.t('errors:channels.network')) }
}

export async function parseChannels(browser: EmbeddedBrowser, share: string, signal: AbortSignal): Promise<ParsePlan> {
  if (!(await browser.hasYuanbaoLogin())) throw new LoginRequired(i18n.t('errors:channels.login'))
  // Tencent's web flow adapted from wechat-mp-tools v2.3.6 (MIT), see THIRD_PARTY_NOTICES.md.
  const parsed = await post<YuanbaoResponse>(browser, YUANBAO_PARSE, new URL(YUANBAO_LOGIN).origin, `${YUANBAO_LOGIN}chat`,
    { type: 'video_channel_url', url: share, scene: 1 }, signal, true)
  const detail = parsed?.msg || parsed?.message || ''
  if (/未登录|请.*登录|登录.*(?:失效|过期)|unauthenticated|login required|not logged in/i.test(detail)) throw new LoginRequired(i18n.t('errors:channels.login'))
  if (/验证码|安全验证|captcha/i.test(detail)) throw new VerificationRequired(i18n.t('errors:channels.verify'))
  const address = parsed?.data?.playable_url
  const preview = typeof address === 'string' ? URL.parse(address) : null
  if (!preview || preview.origin !== CHANNELS_ORIGIN || preview.pathname !== new URL(CHANNELS_PREVIEW).pathname || preview.username || preview.password) {
    throw new Error(i18n.t('errors:channels.unavailable'))
  }
  const generalToken = preview.searchParams.get('token')
  const exportId = preview.searchParams.get('eid')
  if (!generalToken || !exportId) throw new Error(i18n.t('errors:channels.unavailable'))

  const feedApi = new URL('/finder-preview/api/feed/get_feed_info', CHANNELS_ORIGIN)
  feedApi.searchParams.set('_rid', `${Math.floor(Date.now() / 1000).toString(16)}-${randomBytes(4).toString('hex')}`)
  feedApi.searchParams.set('_pageUrl', CHANNELS_PREVIEW)
  const response = await post<FeedResponse>(browser, feedApi.href, CHANNELS_ORIGIN, preview.href, { baseReq: { generalToken }, exportId }, signal)
  const feed = response?.data?.feedInfo
  if (!feed || Number(response.errCode || 0) !== 0) throw new Error(i18n.t('errors:channels.unavailable'))

  const candidates = [
    { id: 'h264', codec: 'h264', label: 'H.264', info: feed.h264VideoInfo },
    { id: 'h265', codec: 'hevc', label: 'H.265', info: feed.h265VideoInfo },
    { id: 'default', codec: undefined, label: i18n.t('errors:channels.defaultStream'), info: feed },
  ]
  const unique = new Set<string>()
  const available = await Promise.all(candidates.map(async candidate => {
    const url = mediaUrl(candidate.info?.videoUrl)
    if (!url || unique.has(url)) return
    unique.add(url)
    const mp4 = await probeMp4(browser, url, preview.href, signal)
    if (!mp4) return
    return { ...candidate, url, height: positive(candidate.info?.height), width: positive(candidate.info?.width), size: mp4.size || positive(candidate.info?.fileSize) }
  }))
  const variants = available.filter(variant => variant !== undefined)
  if (!variants.length) throw new Error(i18n.t('errors:channels.noStream'))

  const title = (typeof feed.description === 'string' && feed.description.trim().slice(0, 300)) || i18n.t('errors:channels.video')
  const author = response.data?.authorInfo?.nickname
  const cover = mediaUrl(feed.coverUrl)
  const thumbnail = cover ? new URL(cover) : undefined
  // The CDN video and preview addresses contain temporary access tokens. Keep them out of results.
  if (thumbnail) { thumbnail.search = ''; thumbnail.hash = '' }
  const timestamp = positive(feed.createtime)
  const publishedAt = timestamp && (timestamp >= 100_000_000_000 ? Math.floor(timestamp / 1000) : timestamp)
  const id = new URL(share).pathname.split('/').at(-1)!
  const item: MediaItem = {
    id: '1', mediaId: id, kind: 'video', title, author: typeof author === 'string' ? author : undefined,
    thumbnail: thumbnail?.href, publishedAt,
    formats: variants.map(({ id: formatId, label, height, width, size }) => ({
      id: formatId, label: `${label}${width && height ? ` · ${width} × ${height}` : ''}`, height, size, source: 'playback', audioOnly: false, extension: 'mp4',
    })),
  }
  const result: MediaResult = { id: randomUUID(), url: share, platform: '微信视频号', method: 'browser', title, items: [item] }
  const info: RawInfo = {
    id, title, webpage_url: share, extractor: 'wechat:channels', thumbnail: item.thumbnail,
    formats: variants.map(variant => ({ format_id: variant.id, url: variant.url, ext: 'mp4', vcodec: variant.codec, height: variant.height, filesize: variant.size, protocol: 'https' })),
  }
  const source: DownloadSource = { kind: 'engine', request: {
    operation: 'download', url: share, info, headers: { Referer: preview.href, 'User-Agent': browser.userAgent },
  } }
  return {
    result, catalog: new Map([[item.id, item]]), sources: new Map([[item.id, source]]),
  }
}
