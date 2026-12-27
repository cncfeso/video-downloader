import { randomUUID } from 'node:crypto'
import type { MediaResult, MediaItem, VideoSource } from '../../shared/contracts'
import { i18n } from '../../shared/i18n'

export const ARTICLE_HOSTS = /(^|\.)mp\.weixin\.qq\.com$/

export type RawInfo = {
  id?: string; title?: string; webpage_url?: string; original_url?: string; url?: string; ext?: string; duration?: number; thumbnail?: string;
  thumbnails?: { url?: string; width?: number }[]; _type?: string;
  view_count?: number; comment_count?: number; uploader?: string; uploader_id?: string; channel_id?: string; artist?: string; channel?: string; timestamp?: number; upload_date?: string;
  extractor_key?: string; extractor?: string; vcodec?: string; entries?: RawInfo[]; playlist_index?: number; playlist_count?: number;
  formats?: RawFormat[]
}

const bestThumbnail = (value: RawInfo | undefined): string | undefined => value?.thumbnail || value?.thumbnails?.filter(item => item.url).sort((first, second) => (second.width || 0) - (first.width || 0))[0]?.url
type RawFormat = { url?: string; format_id: string; width?: number; height?: number; fps?: number; format_note?: string; ext?: string; vcodec?: string; acodec?: string; has_drm?: boolean; filesize?: number; filesize_approx?: number; tbr?: number; abr?: number; language?: string; language_preference?: number; audio_channels?: number; asr?: number; is_drc?: boolean; protocol?: string; fragments?: { url: string; duration?: number; filesize?: number }[] }

export const knownWatermarkedUrl = (url: string) => /^https?:\/\/[^/?#]+[^?#]*\/playwm(?:[/?#]|$)/i.test(url)

export function stableXiaohongshuFormats(formats: RawFormat[]): RawFormat[] {
  const variants = new Map<string, RawFormat>()
  for (const format of formats) {
    // The extractor numbers web URLs by their array position. A backup CDN appearing/disappearing
    // can change that position, although the actual resolution and encoding stayed the same.
    const id = format.format_id === 'direct' ? 'direct'
      : `xhs-${[format.width || 0, format.height || 0, format.fps || 0, format.vcodec || 'unknown', format.acodec || 'unknown', format.tbr || 0].join('-').replace(/[^\w.-]/g, '_')}`
    if (!variants.has(id)) variants.set(id, { ...format, format_id: id })
  }
  return [...variants.values()]
}

function sourceOf(format: RawFormat, platform: string): VideoSource | undefined {
  if (/(?:^|,\s*)watermarked(?:\s*,|$)/i.test(format.format_note?.trim() || '') || (format.url && knownWatermarkedUrl(format.url))) return 'watermarked'
  // The Xiaohongshu extractor emits this ID only after it checks the originVideoKey CDN URL.
  if (platform === '小红书' && format.format_id === 'direct') return 'original'
  if (['Bilibili', '抖音', '小红书', '微信视频号'].includes(platform)) return 'playback'
}

function resolution(format: RawFormat): number | undefined {
  if (!format.height) return undefined
  return format.width ? Math.min(format.width, format.height) : format.height
}

// A stream's size as the platform states it - exact where it knows, approximate where it gives one -
// and otherwise its bitrate over the whole duration.
function streamSize(format: RawFormat | undefined, duration: number | undefined): number | undefined {
  if (!format) return undefined
  if (format.filesize) return format.filesize
  if (format.filesize_approx) return format.filesize_approx
  // yt-dlp's tbr is kbit/s; convert to bytes only once.
  return format.tbr && duration ? Math.round(format.tbr * 1000 / 8 * duration) : undefined
}

// What each platform calls a quality tier. 哔哩哔哩's extractor leaves format_note empty, so its own
// names are put back by height and frame rate; YouTube's format_note already is its name ('720p60').
function tierName(format: RawFormat, platform: string): string {
  const height = resolution(format) || 0
  const smooth = (format.fps || 0) >= 50
  if (platform === 'Bilibili') {
    if (height === 4320) return i18n.t('errors:media.tier.8k')
    if (height === 2160) return i18n.t('errors:media.tier.4k')
    if (height === 1080) return i18n.t(smooth ? 'errors:media.tier.1080p60' : 'errors:media.tier.1080p')
    if (height === 720) return i18n.t(smooth ? 'errors:media.tier.720p60' : 'errors:media.tier.720p')
    if (height === 480) return i18n.t('errors:media.tier.480p')
    if (height === 360) return i18n.t('errors:media.tier.360p')
  }
  if (format.format_note && /^\d{3,4}p/.test(format.format_note)) return format.format_note
  return `${height}p${smooth ? Math.round(format.fps!) : ''}`
}

// One entry per tier, as the platform shows it. A tier comes in several codecs with the same name -
// 哔哩哔哩 lists AVC, HEVC and AV1 of every height - and three identical names are no choice at all.
// AVC is the one kept: every player takes it, and its format id is the one that recurs from video to
// video (30064 is 720P on every 哔哩哔哩 video, 137 is 1080p on every YouTube one), which is what lets
// a tier picked on a listing's first video apply to the rest. Audio-only formats are left to 仅音频.
function tiersOf(formats: RawFormat[], platform: string, duration?: number): MediaItem['formats'] {
  // The audio a video-only tier is merged with: the best audio stream, as the download picks it.
  const audio = formats.filter(format => format.vcodec === 'none' && format.acodec && format.acodec !== 'none')
    .sort((first, second) => (second.tbr || 0) - (first.tbr || 0))[0]
  const byName = new Map<string, { format: RawFormat; source?: VideoSource }>()
  // The last format of each tier in yt-dlp's order: the one it prefers, and so the one a default
  // download ('bv*+ba') takes at that height (measured: HEVC 30066 / 30077 on 哔哩哔哩, 616 on YouTube).
  const preferred = new Map<string, RawFormat>()
  for (const format of formats) {
    // A missing vcodec is a codec yt-dlp could not name, not an absent video: 哔哩哔哩's progressive MP4s
    // (16 / 32 / 64, audio muxed in) come that way to a visitor, and were every tier such a video had.
    // Only 'none' says there is no picture.
    if (format.has_drm || format.ext === 'mhtml' || format.vcodec === 'none') continue
    const source = sourceOf(format, platform)
    const direct = !format.height && !source && !!format.url && /^https?:\/\//i.test(format.url)
      && !!format.format_id && /^[\w.-]+$/.test(format.format_id)
      && (/^(?:mp4|m4v|mov|webm|mkv)$/i.test(format.ext || '') || /^m3u8/.test(format.protocol || ''))
    if (!format.height && !source && !direct) continue
    const name = source === 'original' ? i18n.t('errors:media.originalVideo')
      : direct ? i18n.t('errors:media.directVideo')
      : format.height ? tierName(format, platform) : i18n.t('errors:media.currentVideo')
    const held = byName.get(name)
    // AVC first, and a video-only stream over one with its audio already muxed in. The muxed ones are
    // YouTube's legacy formats (18 is 360p), which the download session is not always offered: picking
    // 360p then fell through to the best and fetched 1080p (measured 2026-09-24). A video-only stream
    // is merged with the best audio, which is what every other tier does anyway.
    const rank = (candidate?: RawFormat) => (/^avc/.test(candidate?.vcodec || '') ? 2 : 0) + (candidate?.acodec === 'none' ? 1 : 0)
    // yt-dlp lists formats worst first, so a later one of the same rank is the better one.
    const priority = source === 'watermarked' ? 0 : 1
    const heldPriority = held?.source === 'watermarked' ? 0 : 1
    if (!held || priority > heldPriority || (priority === heldPriority && rank(format) >= rank(held.format))) byName.set(name, { format, source })
    preferred.set(name, format)
  }
  // The whole download for one video format: the stream plus the audio it is merged with, if it has none.
  const measure = (format: RawFormat) => {
    const merged = format.acodec === 'none' ? audio : undefined
    const video = streamSize(format, duration)
    const size = video === undefined ? undefined : video + (streamSize(merged, duration) || 0)
    const bitrate = format.tbr ? format.tbr + (merged?.tbr || 0) : undefined
    return { size, bitrate }
  }
  const sourceRank = (source?: VideoSource) => source === 'original' ? 2 : source === 'watermarked' ? 0 : 1
  return [...byName.entries()].sort(([, first], [, second]) => sourceRank(second.source) - sourceRank(first.source)
    || (resolution(second.format) || 0) - (resolution(first.format) || 0) || (second.format.fps || 0) - (first.format.fps || 0))
    .map(([name, { format, source }]) => {
      const own = measure(format)
      const taken = measure(preferred.get(name) || format)
      return { id: format.format_id, label: name, height: resolution(format), ...(source ? { source } : {}), extension: format.ext || '', audioOnly: false, ...own, preferredSize: taken.size, preferredBitrate: taken.bitrate }
    })
}

// Keep distinct languages and qualities, rather than presenting every transport/client duplicate.
// Format IDs and safe language metadata reach the window; signed stream URLs remain in the engine.
function audioTiersOf(formats: RawFormat[], duration?: number): NonNullable<MediaItem['audioFormats']> {
  const groups = new Map<string, { format: RawFormat; order: number; level: 'high' | 'standard' | 'low' }>()
  const codecOf = (format: RawFormat) => /^mp4a|^aac/i.test(format.acodec!) ? 'AAC' : format.acodec!.toUpperCase()
  formats.forEach((format, order) => {
    if (format.has_drm || format.vcodec !== 'none' || !format.acodec || format.acodec === 'none') return
    const bitrate = format.abr || format.tbr || 0
    const itag = format.format_id.split('-')[0]
    const level = itag === '249' || itag === '139' ? 'low' : itag === '250' ? 'standard' : bitrate && bitrate <= 55 ? 'low' : bitrate && bitrate <= 90 ? 'standard' : 'high'
    const role = /description|descriptive|commentary|音频描述|口述|解说|评论音轨/i.exec(format.format_note || '')?.[0].toLowerCase() || ''
    // YouTube itags define real quality tiers even when VBR measurements vary.
    // Other platforms can offer several AAC rates in the same broad quality
    // band (Bilibili 66/123/161 kbps); preserve those separate choices.
    const quality = ['139', '140', '249', '250', '251'].includes(itag) ? itag : bitrate ? Math.round(bitrate / 32) * 32 : format.format_id
    const key = [format.language || '', codecOf(format), quality, format.audio_channels || 2, format.asr || 0, role].join('|')
    const held = groups.get(key)
    const compressed = (value: RawFormat) => Boolean(value.is_drc || /\bdrc\b/i.test(value.format_id + ' ' + (value.format_note || '')))
    // Prefer uncompressed dynamics; within that group keep yt-dlp's last (preferred) format.
    if (!held || compressed(held.format) && !compressed(format) || compressed(held.format) === compressed(format)) groups.set(key, { format, order, level })
  })
  return [...groups.values()].sort((first, second) => (second.format.language_preference || 0) - (first.format.language_preference || 0) || second.order - first.order).map(({ format, level }) => {
    const bitrate = format.abr || format.tbr
    const codec = codecOf(format)
    const role = /description|descriptive|commentary|音频描述|口述|解说|评论音轨/i.test(format.format_note || '') ? format.format_note : undefined
    const label = [codec, i18n.t(`result:audioQuality.levels.${level}`), bitrate ? `${Math.round(bitrate)} kbps` : undefined,
      format.audio_channels && format.audio_channels > 2 ? `${format.audio_channels} ch` : undefined, role].filter(Boolean).join(' · ')
    let audioLanguageLabel = format.language
    if (format.language) {
      try { audioLanguageLabel = new Intl.DisplayNames([i18n.language === 'en' ? 'en' : 'zh'], { type: 'language' }).of(format.language) || format.language } catch { /* Retain unusual platform language codes. */ }
    }
    return { id: format.format_id, label, audioOnly: true, extension: format.ext || '', bitrate, size: streamSize({ ...format, tbr: bitrate }, duration),
      audioLanguage: format.language, audioLanguageLabel, audioOriginal: /\boriginal\b|原始|原声|原音/i.test(format.format_note || '') || (format.language_preference || 0) >= 10 }
  })
}

// Hosts that hand out a short link instead of the page. The address the user pasted says nothing
// about what is behind it, so it has to be followed before anything can route on it.
export const SHORTENERS = /^(v\.douyin\.com|b23\.tv|xhslink\.(com|cn))$/i

// Tracking parameters platforms staple onto a shared link. They identify the share, not the work, so
// they are dropped: two shares of one post are one post, and the queue tells duplicates apart by
// address. Named rather than matched by shape - a single-letter parameter is a real one on plenty of
// sites - so 's' and 't' are only dropped where X is the site that added them.
const SHARED = ['stkn', 'igsh', 'share_token', 'share_source', 'from_tab_name', 'spm_id_from', 'vd_source']
const SHARED_BY_X = ['s', 't']

export function normalizeUrl(input: string): string {
  const candidates = input.replace(/[,;]+(?=https?:\/\/)/gi, ' ').match(/https?:\/\/[^\s<>"「」【】《》“”‘’，。！？；（）、]+/gi)
  if (!candidates) throw new Error(i18n.t('errors:media.invalidUrl'))
  const links = new Set(candidates.map(candidate => canonicalUrl(candidate.replace(/[.,!;:)\]]+$/, ''))))
  if (links.size !== 1) throw new Error(i18n.t('errors:media.multipleUrls'))
  return [...links][0]
}

function canonicalUrl(candidate: string): string {
  const url = new URL(candidate)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(i18n.t('errors:media.unsupportedUrl'))
  // Both the short-drama catalogue and 精选 open a work in a modal. Its numeric id, rather
  // than the surrounding feed's path, identifies the work the user shared.
  if (/(^|\.)douyin\.com$/.test(url.hostname) && /^\/(series|jingxuan)\/?$/.test(url.pathname)) {
    const episode = url.searchParams.get('modal_id')
    if (episode && /^\d+$/.test(episode)) return `https://www.douyin.com/video/${episode}`
  }
  // Editing URLSearchParams can also re-encode unrelated signed query parameters. Leave
  // direct media addresses intact and strip tracking names only on recognized share pages.
  if (/(^|\.)(bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com|xiaohongshu\.com|xhslink\.(?:com|cn)|instagram\.com|x\.com|twitter\.com|youtube\.com|youtu\.be|tiktok\.com|weibo\.com|weixin\.qq\.com)$/.test(url.hostname)) {
    const x = /(^|\.)(x\.com|twitter\.com)$/.test(url.hostname)
    const query = url.search.slice(1).split('&').filter(pair => {
      const name = pair.split('=', 1)[0]
      return !name.startsWith('utm_') && !SHARED.includes(name) && !(x && SHARED_BY_X.includes(name))
    })
    url.search = query.join('&')
  }
  return url.href
}

export function platformOf(url: string): string {
  const host = new URL(url).hostname
  const platforms: [RegExp, string][] = [
    [/(^|\.)(bilibili\.com|b23\.tv)$/, 'Bilibili'], [/(^|\.)(youtube\.com|youtu\.be)$/, 'YouTube'],
    [/(^|\.)(douyin\.com|iesdouyin\.com)$/, '抖音'], [/(^|\.)(xiaohongshu\.com|xhslink\.(com|cn))$/, '小红书'],
    [/(^|\.)(weibo\.com|weibo\.cn)$/, '微博'], [/(^|\.)tiktok\.com$/, 'TikTok'], [/(^|\.)(x\.com|twitter\.com)$/, 'X'],
    [/(^|\.)instagram\.com$/, 'Instagram'], [/(^|\.)mp\.weixin\.qq\.com$/, '微信公众号'],
    [/^(?:channels\.)?weixin\.qq\.com$/, '微信视频号'],
  ]
  return platforms.find(([pattern]) => pattern.test(host))?.[1] ?? host.replace(/^www\./, '')
}

// The most entries a playlist is read for. It matches the engine's own 'playlistend', so a list longer
// than this arrives already cut short and neither side can see past it.
export const ENTRY_LIMIT = 100

// A YouTube channel is a playlist of tab playlists, so one level of flattening would list the tabs
// themselves as downloadable items. Recurse until the leaves, which are the actual media.
export function flattenEntries(raw: RawInfo, limit = ENTRY_LIMIT): RawInfo[] {
  const flat: RawInfo[] = []
  const walk = (node: RawInfo) => {
    const children = node.entries?.filter(Boolean) || []
    if (!children.length) { flat.push(node); return }
    for (const child of children) { if (flat.length >= limit) return; walk(child) }
  }
  walk(raw)
  return flat.slice(0, limit)
}

// yt-dlp reports the publish time as an epoch on a full extraction and as a plain 'YYYYMMDD' on a flat one.
function publishedAt(entry: RawInfo): number | undefined {
  if (entry.timestamp) return entry.timestamp
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(entry.upload_date || '')
  return date ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime() / 1000 : undefined
}

export function mediaResult(raw: RawInfo, url: string, method: MediaResult['method'], start = 1): MediaResult {
  const entries = flattenEntries(raw)
  const items: MediaItem[] = entries.map((entry, index) => ({
    id: String(start + index), mediaId: entry.id, url: raw.entries ? entry.webpage_url || entry.original_url || (entry._type === 'url' ? entry.url : undefined) : undefined, title: entry.title || i18n.t('errors:media.item', { index: start + index }), duration: entry.duration,
    views: entry.view_count, comments: entry.comment_count,
    artist: entry.artist || raw.artist, channel: entry.channel || (!raw.entries ? raw.channel : undefined),
    author: entry.uploader || entry.channel || (!raw.entries ? raw.uploader || raw.channel : undefined), publishedAt: publishedAt(entry) ?? (!raw.entries ? publishedAt(raw) : undefined),
    authorId: entry.uploader_id || entry.channel_id || (!raw.entries ? raw.uploader_id || raw.channel_id : undefined),
    // Channel and playlist entries carry a thumbnails list instead of a single thumbnail.
    thumbnail: bestThumbnail(entry) || bestThumbnail(raw),
    kind: entry.vcodec === 'none' ? 'audio' : 'video',
    formats: tiersOf(entry.formats || [], platformOf(url), entry.duration),
    audioFormats: audioTiersOf(entry.formats || [], entry.duration),
  }))
  if (!items.length && start === 1) throw new Error(i18n.t('errors:media.nothingFound'))
  // A list that filled the limit exactly is one the engine stopped at rather than reached the end of:
  // 'playlistend' cuts it off there, and a YouTube Mix has no end to reach at all. Saying so is the
  // difference between a listing that is short and one the user is being shown only the front of.
  // The full length is reported where the platform gave one, and left off where it did not.
  const paginated = Boolean(raw.entries)
  const title = raw.title || items[0]?.title || i18n.t('errors:parse.group')
  const group = paginated ? { id: 'playlist', title, directory: title, itemIds: items.map(item => item.id), pagination: { index: Math.floor((start - 1) / ENTRY_LIMIT) + 1, size: ENTRY_LIMIT, total: raw.playlist_count, hasMore: raw.playlist_count === undefined ? items.length === ENTRY_LIMIT : items.length > 0 && start - 1 + items.length < raw.playlist_count } } : undefined
  return { id: randomUUID(), url, title, platform: platformOf(url), method, listing: paginated ? 'collection' : undefined, groups: group ? [group] : undefined, items }
}

export function needsBrowser(message: string): boolean {
  return /cookie|sign.?in|log.?in|登录|验证|captcha|403|412|bot|unsupported url|unable to extract|no video|not available|signature/i.test(message)
}
