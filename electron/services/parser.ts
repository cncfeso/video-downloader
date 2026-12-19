import { randomUUID } from 'node:crypto'
import type { MediaGroup, MediaItem, MediaResult } from '../../shared/contracts'
import { Engine, type Cookie, type EngineRequest } from './engine'
import type { EmbeddedBrowser } from './browser'
import { findAdapter } from './listings'
import { LoginRequired, VerificationRequired } from './login'
import { logger } from './log'
import { i18n } from '../../shared/i18n'
import { BilibiliApi } from './listings/bilibili-api'
import { channelsShareUrl, parseChannels } from './channels'
import { ARTICLE_HOSTS, SHORTENERS, flattenEntries, mediaResult, needsBrowser, normalizeUrl, platformOf, stableXiaohongshuFormats, type RawInfo } from './media'

const log = logger('parser')

// 'collection' is not a file: it is a whole collection picked from a catalogue, expanded into its
// items when the download is asked for (see Parser.expand). It never reaches the queue as itself.
export type DownloadSource = { kind: 'engine'; request: EngineRequest; resolvedInfo?: RawInfo } | { kind: 'http'; url: string; cookies: Cookie[]; headers: Record<string, string>; extension: string } | { kind: 'collection'; url: string }
// 'result' holds the page on screen; 'catalog' keeps every item seen so far, so a selection made on an
// earlier page still resolves when the download is finally started.
export type ParsePlan = {
  resolvedAt?: number
  result: MediaResult; sources: Map<string, DownloadSource>; catalog: Map<string, MediaItem>
  loadFormats?: (signal: AbortSignal) => Promise<RawInfo>; sampleItemId?: string; formatController?: AbortController
}
// 'page' and 'group' say which page of which tab is wanted; 'single' asks for the one piece of media
// the address names and nothing around it, which is what a queued job re-resolving itself wants: its
// URL is one post out of a listing, and expanding that listing again would download all of it.
export type ParseOptions = { browserOnly?: boolean; page?: number; group?: string; order?: 'reverse'; single?: boolean; sharedVideo?: boolean; reuse?: boolean; fresh?: boolean }
// How many items of a listing are kept. A collection of several hundred still fits; the cap is there so
// one parse cannot fill the window with more rows than anyone picks from.

// Creator home pages are listings of posts, so they take the browser listing route instead of yt-dlp.
// Only where an adapter knows the platform's listing API: that route asks the API from inside a page
// and has nothing else to offer, so a platform without one is better served by yt-dlp than by a route
// that would open a window and find nothing to call. 抖音 is the one that lands there today.
export function isProfileUrl(url: string): boolean {
  return Boolean(findAdapter(url))
}

// Listings the client will not walk. Saying so is kinder than letting the address fall through to a
// route that was never going to serve it and failing there for a reason that reads like a login problem.
// Home and feed pages are the other half of that: no extractor takes them, the page route reads no
// media from them, and the sign-in hint that follows is about the wrong thing.
const REFUSED: { host: RegExp; path: RegExp; message: () => string }[] = [
  { host: /(^|\.)xiaohongshu\.com$/, path: /\/user\/profile\//, message: () => i18n.t('errors:parse.xiaohongshuProfile') },
  { host: /(^|\.)bilibili\.com$/, path: /^\/$|^\/v(\/|$)|^\/video\/?$|^\/bangumi\/?$|^\/anime\/?$|^\/dynamic|^\/feed/, message: () => i18n.t('errors:parse.notAResource') },
  { host: /(^|\.)douyin\.com$/, path: /^\/$|^\/discover|^\/hot|^\/search/, message: () => i18n.t('errors:parse.notAResource') },
  { host: /(^|\.)youtube\.com$/, path: /^\/$|^\/feed\/|^\/results/, message: () => i18n.t('errors:parse.notAResource') },
  { host: /(^|\.)(x|twitter)\.com$/, path: /^\/$|^\/home|^\/explore|^\/search/, message: () => i18n.t('errors:parse.notAResource') },
  { host: /(^|\.)weibo\.com$/, path: /^\/$|^\/hot|^\/search/, message: () => i18n.t('errors:parse.notAResource') },
  { host: /(^|\.)instagram\.com$/, path: /^\/$|^\/explore/, message: () => i18n.t('errors:parse.notAResource') },
]

// Pages a platform sends a visitor to instead of the one they asked for, when it wants a check passed
// first. Landing on one is not the page being empty, and the two are worth telling apart.
const CHALLENGES = /wappoc_appmsgcaptcha|\/captcha|\/verify|passport\.weibo|\/challenge/i

// The long numeric id a media host files one video under. X serves one video as a master playlist,
// a playlist per quality and an init segment per track - measured on one timeline video: nine captured
// addresses, every one of them under 'amplify_video/<id>/' - and its poster as
// 'amplify_video_thumb/<id>/'. The id is what says those are one video, and which poster is its.
const mediaIdOf = (address: string) => /\/(\d{12,})\//.exec(address)?.[1]

// One entry per video rather than per captured address: of the addresses sharing an id, the playlist
// with the shortest path is the master, which the engine expands into every quality itself. Addresses
// without an id are kept as they were - nothing says they belong together.
export function collapseStreams(addresses: string[]): string[] {
  const kept: string[] = []
  const byId = new Map<string, number>()
  const manifest = (address: string) => /\.(m3u8|mpd)(\?|$)/i.test(address)
  const rank = (address: string) => (manifest(address) ? 0 : 1_000_000) + new URL(address).pathname.length
  for (const address of addresses) {
    const id = mediaIdOf(address)
    if (!id) { kept.push(address); continue }
    const at = byId.get(id)
    if (at === undefined) { byId.set(id, kept.length); kept.push(address) }
    else if (rank(address) < rank(kept[at])) kept[at] = address
  }
  return kept
}

export function refusalFor(url: string): string | undefined {
  const { hostname, pathname } = new URL(url)
  return REFUSED.find(entry => entry.host.test(hostname) && entry.path.test(pathname))?.message()
}

function sharedBilibiliVideo(address: string): string {
  const url = new URL(address)
  const id = /^\/video\/(BV[0-9A-Za-z]+|av\d+)\/?$/.exec(url.pathname)?.[1]
  if (!id || !/(^|\.)bilibili\.com$/.test(url.hostname)) return address
  const part = url.searchParams.get('p') ?? '1'
  if (!/^\d+$/.test(part) || !Number.isSafeInteger(Number(part)) || Number(part) < 1) throw new Error(i18n.t('errors:media.invalidUrl'))
  // Give both the WBI path and the fallback extractor an explicit part. An implicit p=1 can
  // otherwise be interpreted as an anthology, even when the user shared one video.
  return `https://www.bilibili.com/video/${id}?p=${Number(part)}`
}

function desktopDouyinVideo(address: string): string | undefined {
  const url = new URL(address)
  const id = /^\/share\/video\/(\d+)\/?$/.exec(url.pathname)?.[1]
  if (id && /(^|\.)iesdouyin\.com$/.test(url.hostname)) return `https://www.douyin.com/video/${id}`
}

// How long a single work's parse is worth keeping. A picture post becomes one task per picture, and
// every one of them resolves the same post when it runs: without this, nine pictures cost nine
// parses of one page. Short, because the addresses a parse hands out are signed and time-limited -
// 微信公众号's are minutes, not hours - so a stale plan is worse than a second parse.
const REUSE_PARSE_FOR = 2 * 60 * 1_000

export class Parser {
  private bilibili: BilibiliApi
  // The last few single-work parses, reused by download resolution. Listings keep their own pages
  // and selection, while an explicit new parse still reads fresh metadata.
  private recent = new Map<string, { plan: ParsePlan; at: number }>()
  constructor(private engine: Engine, private browser: EmbeddedBrowser, private fetcher: (url: string, init?: RequestInit) => Promise<Response> = fetch,
    private redirect?: (url: string, method: 'HEAD' | 'GET', signal: AbortSignal) => Promise<string | undefined>) { this.bilibili = new BilibiliApi(browser) }
  invalidate(): void { this.recent.clear() }
  private rememberWork(address: string, plan: ParsePlan): void {
    if (plan.result.listing || plan.loadFormats) return
    const now = Date.now()
    for (const [key, entry] of this.recent) {
      if (now - entry.at >= REUSE_PARSE_FOR || key === address) this.recent.delete(key)
    }
    if (this.recent.size >= 8) this.recent.delete(this.recent.keys().next().value!)
    this.recent.set(address, { plan, at: now })
  }
  private async extract(request: EngineRequest, signal: AbortSignal): Promise<RawInfo> {
    const raw = await this.engine.request<RawInfo>(request, signal)
    const entries = flattenEntries(raw)
    // Bilibili番剧 flat entries already carry the episode URLs needed by the download phase. A full
    // fallback extraction would visit every episode while merely listing the season and quickly trips
    // Bilibili risk control; the selected episode is resolved later by its own download task.
    if (/\/bangumi\//i.test(request.url || '')) {
      // Flat season entries often omit covers, while the season page embeds one shared poster. Read
      // only that page metadata once; never expand the episode URLs during listing.
      if (!raw.thumbnail && !raw.thumbnails?.length) {
        try {
          const response = await this.fetcher(request.url!, { headers: request.headers, signal })
          const html = await response.text()
          const cover = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i.exec(html)?.[1]
          if (cover) raw.thumbnail = cover
        } catch { /* The list remains usable without a cover if the metadata request is blocked. */ }
      }
      return raw
    }
    // Bilibili 番剧 returns flat entries holding nothing but an id and a url, which would label every
    // episode with the series title. Pay for the full extraction only where the cheap listing is empty.
    if (entries.length > 1 && entries.filter(entry => entry.title).length * 2 < entries.length) {
      return this.engine.request<RawInfo>({ ...request, flat: false }, signal)
    }
    return raw
  }
  private fromEngine(raw: RawInfo, request: EngineRequest, method: 'direct' | 'browser', page = 1): ParsePlan {
    if (raw.extractor_key === 'XiaoHongShu' && raw.formats) raw = { ...raw, formats: stableXiaohongshuFormats(raw.formats) }
    const start = raw.entries ? (page - 1) * 100 + 1 : 1
    const result = mediaResult(raw, request.url!, method, start)
    const entries = flattenEntries(raw)
    const parent = raw.webpage_url || raw.original_url || request.url
    return { result, catalog: new Map(result.items.map(item => [item.id, item])), sources: new Map(result.items.map((item, index): [string, DownloadSource] => {
      const entry = entries[index]
      // Nested playlists (a YouTube channel's tabs) have no single index to pass down, so each entry is
      // downloaded from its own page. Parts that share the parent page — a Bilibili 分P — keep the index.
      // A flat playlist entry carries only 'url'; a fully extracted one carries 'webpage_url'.
      const page = entry?.webpage_url || entry?.original_url || (entry?._type === 'url' ? entry.url : undefined)
      const target = page && page !== parent ? page : undefined
      // WBI's playback API and Xiaohongshu's synthetic format IDs can differ on a second
      // extraction. Keep the formats this parse actually resolved for a pinned selection.
      const pinSource = raw.extractor === 'bilibili-api' || raw.extractor_key === 'BiliBili' || raw.extractor_key === 'XiaoHongShu'
      const resolvedInfo = !raw.entries && pinSource ? raw : undefined
      return [item.id, { kind: 'engine', resolvedInfo, request: { ...request, operation: 'download', url: target || request.url, entry: target || !raw.entries ? undefined : Number(item.id) } }]
    })) }
  }

  // A short link says nothing about what is behind it, and everything downstream routes on the
  // address: which adapter claims it, which platform it is filed under, whether it is a 短剧. So it is
  // followed first. Through the client's own session, like every other request, and best-effort - a
  // shortener that will not answer leaves the address as it was, which is no worse than not trying.
  private async resolve(url: string, signal: AbortSignal): Promise<string> {
    if (!SHORTENERS.test(new URL(url).hostname)) return url
    for (const method of ['HEAD', 'GET'] as const) {
      try {
        let target = url
        const visited = new Set<string>()
        // Read each redirect, stopping once the address can be routed to a platform adapter.
        for (let hop = 0; hop < 10 && !visited.has(target); hop += 1) {
          visited.add(target)
          let location: string | undefined | null
          if (this.redirect) location = await this.redirect(target, method, signal)
          else {
            const response = await this.fetcher(target, { method, redirect: 'manual', signal })
            location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null
            void response.body?.cancel().catch(() => {})
            if (!location && response.url && response.url !== url) return normalizeUrl(response.url)
          }
          if (!location) break
          target = normalizeUrl(new URL(location, target).href)
          if (!SHORTENERS.test(new URL(target).hostname)) return target
        }
      } catch { signal.throwIfAborted() }
    }
    return url
  }

  // Every item of a collection, every page of it, as one plan: what a whole collection picked from a
  // catalogue becomes when it is downloaded. Each item keeps its own address, so the queue treats it
  // like any listing entry - one task per item, re-resolving itself - and the collection's name is the
  // batch and the directory. Pages are walked one after another, at the listing's own pace.
  async expand(url: string, signal: AbortSignal): Promise<ParsePlan> {
    let plan: ParsePlan | undefined
    for (let page = 1; ; page += 1) {
      const next = await this.read(url, signal, { page, group: 'collection' })
      const group = next.result.groups?.find(found => found.id === 'collection')
      const countBefore = plan?.result.items.length || 0
      if (!plan) {
        // What cannot be bought here is not queued: a paid 短剧 episode would only fail as a task.
        plan = next
        const locked = new Set(plan.result.items.filter(item => item.wall).map(item => item.id))
        plan.result.items = plan.result.items.filter(item => !locked.has(item.id))
        for (const id of locked) { plan.catalog.delete(id); plan.sources.delete(id) }
        for (const found of plan.result.groups || []) found.itemIds = found.itemIds.filter(id => !locked.has(id))
      }
      else {
        for (const item of next.result.items) {
          if (plan.catalog.has(item.id) || item.wall) continue
          plan.result.items.push(item); plan.catalog.set(item.id, item)
          const source = next.sources.get(item.id)
          if (source) plan.sources.set(item.id, source)
          plan.result.groups?.[0]?.itemIds.push(item.id)
        }
      }
      if (!group?.pagination?.hasMore) break
      if (page > 1 && plan.result.items.length === countBefore) throw new Error(i18n.t('errors:parse.listingStalled'))
    }
    if (!plan?.result.items.length) throw new Error(i18n.t('errors:parse.collectionEmpty'))
    return plan
  }

  // Preserve the positional call contract; the reserved slot accepts no browser profile.
  async parse(input: string, _reserved: undefined, signal: AbortSignal, options: ParseOptions = {}): Promise<ParsePlan> {
    const normalized = normalizeUrl(input)
    const channels = channelsShareUrl(normalized)
    const resolved = channels || await this.resolve(normalized, signal)
    const address = options.single ? sharedBilibiliVideo(resolved) : resolved
    // A post an adapter reads file by file is re-resolved once per file by the tasks it splits into,
    // so it is kept like a single work: an eight-picture carousel is one read, not eight.
    const held = this.recent.get(address)
    if (!options.sharedVideo && !options.fresh && (options.single || options.reuse || findAdapter(address)?.post) && held && Date.now() - held.at < REUSE_PARSE_FOR) return held.plan
    const desktop = options.single ? desktopDouyinVideo(address) : undefined
    const plan = channels ? await parseChannels(this.browser, channels, signal)
      : desktop ? await this.read(desktop, signal, options).catch(() => {
        signal.throwIfAborted()
        return this.read(address, signal, options)
      }) : await this.read(address, signal, options)
    // The compact UI works on a single shared video. A fallback can observe multiple media
    // addresses but, without a matching work and variant manifest, it cannot say they are one video.
    if (options.sharedVideo && (plan.result.listing || plan.result.items.length !== 1 || plan.result.items[0].kind !== 'video')) {
      throw new Error(i18n.t('errors:parse.singleVideoOnly'))
    }
    // Only the last handful: this is for the tasks of one post finishing together, not a history.
    signal.throwIfAborted()
    plan.resolvedAt = Date.now()
    this.rememberWork(address, plan)
    return plan
  }

  private async read(url: string, signal: AbortSignal, { browserOnly = false, page = 1, group, order, single = false }: ParseOptions): Promise<ParsePlan> {
    const refusal = refusalFor(url)
    if (refusal) throw new Error(refusal)
    // An adapter can claim an address and then stand down once it has read it - a 哔哩哔哩 video with no
    // parts and no collection is one video - in which case this falls through to the ordinary route.
    // A job re-resolving its post skips the listing adapters - expanding a listing again would queue
    // all of it - except the ones that read a single post, which is what that job needs.
    const adapter = findAdapter(url)
    log.info(`解析 ${url}${page > 1 ? ` 第 ${page} 页` : ''}${group ? ` · ${group}` : ''}${single ? ' · 单个作品' : ''}${browserOnly ? ' · 仅浏览器' : ''}${adapter ? ` · 列表适配器 ${adapter.id}` : ''}`)
    const direct = await this.bilibili.page(url, page, group, order, single, AbortSignal.any([signal, AbortSignal.timeout(10_000)])).catch(error => {
      signal.throwIfAborted(); log.debug('Bilibili API metadata unavailable; retaining page fallback', error); return undefined
    })
    let pendingFormats: Promise<RawInfo> | undefined
    const directRequest: EngineRequest | undefined = direct ? { operation: 'extract', url: direct.url, cookies: direct.cookies, headers: { Referer: direct.url, 'User-Agent': direct.userAgent } } : undefined
    const loadFormats = direct ? (formatSignal: AbortSignal) => pendingFormats ||= direct.loadFormats(AbortSignal.any([formatSignal, AbortSignal.timeout(10_000)])).catch(async error => {
      formatSignal.throwIfAborted(); log.warn('Bilibili API formats unavailable; using local engine', error)
      // A new or expired session may still need the site's visitor cookies. Only the fallback
      // pays for that visit, then passes the refreshed identity to the established engine route.
      await this.browser.warm(direct.url, formatSignal)
      const identity = await this.browser.identity(direct.url)
      return this.extract({ ...directRequest!, cookies: identity.cookies, headers: { Referer: direct.url, 'User-Agent': identity.userAgent } }, formatSignal)
    }) : undefined
    if (direct?.metadata && !direct.listing) {
      // Queue resolution needs the actual tiers before choosing a format; the window can paint
      // metadata first and fill them in afterwards. Keep both callers on the same API request.
      const plan = this.fromEngine(single ? await loadFormats!(signal) : direct.metadata, directRequest!, 'direct')
      if (!single) { plan.loadFormats = loadFormats; plan.sampleItemId = plan.result.items[0]?.id }
      return plan
    }
    const listing = direct?.listing ? { ...direct.listing, title: direct.listing.title || i18n.t('errors:parse.group'), kind: direct.listing.kind || 'collection' as const, cookies: direct.cookies, userAgent: direct.userAgent }
      : adapter && (!single || adapter.post || adapter.work) ? await this.browser.inspectProfile(url, page, group, signal, order, single) : undefined
    if (listing?.kind === 'work' && listing.sample) {
      const info = listing.sample.info
      return this.fromEngine(info, { operation: 'extract', url, info, cookies: listing.cookies, headers: { Referer: url, 'User-Agent': listing.userAgent } }, 'browser')
    }
    if (listing?.kind === 'post') {
      // One work's files, each fetched as it is: the adapter already has every address, and the
      // engine is the thing that could not read this post.
      const entries = listing.groups.flatMap(found => found.entries).filter(entry => entry.media)
      const items: MediaItem[] = entries.map(({ media: _media, ...entry }) => ({ ...entry, formats: [] }))
      const sources = new Map<string, DownloadSource>(entries.map(entry => [entry.id, {
        kind: 'http', url: entry.media!, cookies: listing.cookies, headers: { Referer: url, 'User-Agent': listing.userAgent },
        extension: /\.(\w{3,4})$/.exec(new URL(entry.media!).pathname)?.[1] || (entry.kind === 'image' ? 'jpg' : 'mp4'),
      }]))
      const result: MediaResult = { id: randomUUID(), url, title: listing.title, platform: platformOf(url), method: 'browser', items }
      return { result, sources, catalog: new Map(items.map(item => [item.id, item])) }
    }
    if (listing && listing.kind !== 'work') {
      const groups: MediaGroup[] = []
      const items: MediaItem[] = []
      const sources = new Map<string, DownloadSource>()
      // Owner identity is listing metadata, shared with subscriptions. Add it when normalizing
      // media rather than changing the raw adapter entry contract. Heterogeneous lists keep each
      // entry's own account; never borrow the owner of a collection or a liked-posts list.
      const path = new URL(url).pathname
      const ownerId = listing.kind !== 'profile' ? undefined : adapter?.id === 'bilibili'
        ? listing.owner?.id || /(?:^\/|\/space\/)(\d+)/.exec(path)?.[1]
        : adapter?.id === 'youtube' ? /^\/(@[^/]+)/.exec(path)?.[1] || listing.owner?.id || /^\/channel\/([^/]+)/.exec(path)?.[1] : undefined
      for (const found of listing.groups) {
        // Entry ids are the platform's own post ids, so the same post keeps its id across pages.
        const entries = found.entries
        groups.push({ id: found.id, title: found.title || i18n.t('errors:parse.group'), kind: found.kind, directory: found.directory, itemIds: entries.map(entry => entry.id), pagination: found.pagination, position: found.position })
        for (const entry of entries) {
          // The post's own address is kept on the item: the window offers it as a link, and it is the
          // same public page the listing was read from.
          const { whole, ...shown } = entry
          const authorId = entry.authorId || (adapter?.id === 'weibo' ? /^https:\/\/weibo\.com\/(\d+)\//.exec(entry.url)?.[1] : ownerId)
          items.push({ ...shown, ...(authorId ? { authorId } : {}), formats: [] })
          sources.set(entry.id, whole ? { kind: 'collection', url: entry.url } : { kind: 'engine', request: { operation: 'download', url: entry.url, cookies: listing.cookies, headers: { Referer: url, 'User-Agent': listing.userAgent } } })
        }
      }
      if (!items.length && page === 1) throw new LoginRequired(i18n.t(listing.kind === 'collection' ? 'errors:parse.listingCollectionEmpty' : 'errors:parse.listingProfileEmpty'))
      const result: MediaResult = { id: randomUUID(), url, title: listing.title, platform: platformOf(url), method: 'browser', listing: listing.kind, groups, items }
      if (listing.sample) {
        const info = listing.sample.info
        const sampleUrl = info.webpage_url || url
        const samplePlan = this.fromEngine(info, { operation: 'extract', url: sampleUrl, info, cookies: listing.cookies, headers: { Referer: sampleUrl, 'User-Agent': listing.userAgent } }, 'browser')
        const sample = samplePlan.result.items[0]
        const item = items.find(item => item.id === listing.sample!.id)
        if (item && sample) { item.formats = sample.formats; item.audioFormats = sample.audioFormats }
        result.formats = sample.formats; result.audioFormats = sample.audioFormats
        this.rememberWork(sampleUrl, samplePlan)
      }
      return { result, sources, catalog: new Map(items.map(item => [item.id, item])), loadFormats, sampleItemId: direct?.sampleId }
    }
    if (!browserOnly && !ARTICLE_HOSTS.test(new URL(url).hostname)) {
      // The engine goes out as whoever the user is inside this client: the cookies they signed in with
      // here, under the same agent the browser session uses. Without this the first attempt is always
      // anonymous, which fails on anything gated and looks like a stranger on everything else.
      // Only for a platform this client knows: visiting the front page of some file host the user
      // pasted a direct link to would cost a page load and teach nobody anything.
      if (platformOf(url) !== new URL(url).hostname.replace(/^www\./, '')) await this.browser.warm(url, signal)
      const { cookies, userAgent } = await this.browser.identity(url)
      const request: EngineRequest = {
        operation: 'extract', url, manifest: /\.m3u8(?:[?#]|$)/i.test(url) || undefined,
        cookies, headers: { 'User-Agent': userAgent },
      }
      let failure: unknown
      try { return this.fromEngine(await this.extract({ ...request, ...(request.url && page > 1 ? { playliststart: (page - 1) * 100 + 1, playlistend: page * 100 } : {}) }, signal), request, 'direct', page) }
      catch (error) { signal.throwIfAborted(); failure = error; log.info('引擎直连失败', error) }
      if (!needsBrowser(String(failure))) {
        // A stable direct media URL is useful even when yt-dlp's generic extractor rejects its extension.
        const response = await this.fetcher(url, { method: 'HEAD', signal })
        const type = response.headers.get('content-type') || ''
        if (response.ok && /^(video|audio|image)\//i.test(type)) {
          const extension = type.split('/')[1]?.split(';')[0] || 'bin'
          const kind = type.startsWith('image/') ? 'image' : type.startsWith('audio/') ? 'audio' : 'video'
          const id = '1'
          const item: MediaItem = { id, title: url.split('/').pop()?.split('?')[0] || i18n.t('errors:parse.media'), kind, formats: [] }
          return { result: { id: randomUUID(), url, title: item.title, platform: platformOf(url), method: 'direct', items: [item] }, catalog: new Map([[id, item]]), sources: new Map([[id, { kind: 'http', url, cookies: [], headers: {}, extension }]]) }
        }
        throw failure
      }
    }
    log.info(`改用应用内浏览器打开页面 ${url}`)
    let media
    try { media = await this.browser.inspect(url, signal) }
    catch (error) { signal.throwIfAborted(); log.warn('应用内浏览器打开页面失败', error); throw new LoginRequired(error instanceof Error ? error.message : i18n.t('errors:parse.signIn')) }
    signal.throwIfAborted()
    if (media.verification || CHALLENGES.test(new URL(media.url).pathname)) throw new VerificationRequired(i18n.t('errors:parse.challenge'))
    // The installed yt-dlp extractor cannot use Douyin's page-signed API. For a single work's
    // browser fallback, reconstruct its two observed tracks and reuse yt-dlp's format selection
    // and FFmpeg merger. Both tracks report video/mp4, so MIME and file extensions are insufficient.
    const requested = new URL(url)
    const landed = new URL(media.url)
    const douyinId = /(^|\.)douyin\.com$/.test(requested.hostname) && /^\/video\/(\d+)\/?$/.exec(requested.pathname)?.[1]
    if (douyinId && landed.hostname === requested.hostname && landed.pathname === requested.pathname) {
      const tracks = { video: new Map<string, { url: string; codec: string }>(), audio: new Map<string, { url: string; codec: string }>() }
      for (const address of media.videos) {
        const stream = new URL(address)
        if (!/(^|\.)douyinvod\.com$/.test(stream.hostname)) continue
        const track = /\/video\/tos\/.+\/media-(video-(hvc1|avc1|av01)|audio-[\w-]*mp4a)\/?$/.exec(stream.pathname)
        if (!track) continue
        const kind = track[1].startsWith('video-') ? 'video' : 'audio'
        // A range retry or CDN hostname change is still the same asset. Keep the newest URL.
        tracks[kind].set(track[0], { url: address, codec: track[2] || 'aac' })
      }
      if (tracks.video.size || tracks.audio.size) {
        // Never pair unrelated preloaded works or claim a silent track is a complete video.
        if (tracks.video.size !== 1 || tracks.audio.size !== 1) throw new Error(i18n.t('errors:parse.incompleteTracks'))
        const video = [...tracks.video.values()][0]
        const audio = [...tracks.audio.values()][0]
        const request: EngineRequest = {
          operation: 'extract', url, cookies: media.cookies, headers: { Referer: media.url, 'User-Agent': media.userAgent },
          info: { id: douyinId, title: media.title, webpage_url: url, thumbnail: media.thumbnail, duration: media.player?.duration,
            extractor: 'browser', extractor_key: 'Generic', formats: [
              { format_id: 'browser-audio', url: audio.url, ext: 'm4a', vcodec: 'none', acodec: audio.codec },
              { format_id: 'browser-video', url: video.url, ext: 'mp4', acodec: 'none',
                vcodec: video.codec === 'hvc1' ? 'hevc' : video.codec === 'av01' ? 'av1' : 'h264', width: media.player?.width, height: media.player?.height },
            ] },
        }
        return this.fromEngine(await this.extract(request, signal), request, 'browser')
      }
    }
    // An article is read off the page and nowhere else: the engine has no extractor for one, so the
    // attempt would only cost a failure. Everything else is offered to it first, because a real
    // extractor beats a DOM sweep whenever there is one.
    if (!media.images.length && !media.article) {
      const request: EngineRequest = { operation: 'extract', url: media.url, cookies: media.cookies, headers: { Referer: media.url, 'User-Agent': media.userAgent }, ...(page > 1 ? { playliststart: (page - 1) * 100 + 1, playlistend: page * 100 } : {}) }
      try { return this.fromEngine(await this.extract(request, signal), request, 'browser', page) }
      catch (error) { signal.throwIfAborted(); log.info('用浏览器身份再交给引擎也失败，改读页面', error) }
    }
    // An article holds several kinds at once - 微信公众号 puts pictures, a music card and a video in
    // one page - and every one of them is downloadable, so they are listed side by side. A player page
    // is one work: its pictures are the poster for the video, not a second thing to download.
    // What the address itself says it is. A 微信公众号 music card answers with an audio file, and
    // labelling it 视频 on the card would be describing it wrongly for no reason.
    const played = (address: string) => ({ address, kind: /\.(mp3|m4a|aac|flac|ogg|opus|wav)(\?|$)/i.test(address) ? 'audio' as const : 'video' as const })
    // Where the page ended up is not where it was asked for, and where it ended up is a verification
    // page. Measured: 微信公众号 sends a cold session to /mp/wappoc_appmsgcaptcha and the article never
    // renders, so the honest answer is "it wants you to pass its check" rather than "this page has no
    // media" - which is true of the captcha page and says nothing about the article.
    if (CHALLENGES.test(new URL(media.url).pathname)) {
      throw new LoginRequired(i18n.t('errors:parse.challenge'))
    }
    const assets: { address: string; kind: MediaItem['kind'] }[] = media.article
      ? [...media.videos.map(played), ...media.images.map(address => ({ address, kind: 'image' as const }))]
      : media.videos.length ? collapseStreams(media.videos).map(played) : media.images.map(address => ({ address, kind: 'image' as const }))
    // The player each stream came from, matched by the id both are filed under, so a card shows its own
    // cover and post rather than the page's share image under the page's title.
    const posterOf = (address: string) => { const id = mediaIdOf(address); return id ? media.posters.find(found => mediaIdOf(found.poster) === id) : undefined }
    if (!assets.length) {
      // On a platform this client knows, an empty page is most often one shown to a visitor it does
      // not know, and signing in is the fix worth offering. Any other site that opened and held no
      // media simply has none - telling its user to sign in would send them after the wrong thing.
      const known = platformOf(url) !== new URL(url).hostname.replace(/^www\./, '')
      if (known) throw new LoginRequired(i18n.t('errors:parse.pageEmptyKnown'))
      throw new Error(i18n.t('errors:parse.pageEmpty'))
    }
    // A single HLS player is one work with selectable variants, rather than a text file to save.
    // The engine owns manifest parsing and downloads; the browser contributes only its session.
    const hls = (address: string) => media.manifests?.includes(address) || /\.m3u8(?:[?#]|$)/i.test(address)
    if (assets.length === 1 && hls(assets[0].address)) {
      const request: EngineRequest = { operation: 'extract', url: assets[0].address, manifest: true, pageUrl: url, mediaTitle: media.title, cookies: media.cookies, headers: { Referer: media.url, 'User-Agent': media.userAgent } }
      const plan = this.fromEngine(await this.extract(request, signal), request, 'browser')
      plan.result.url = url; plan.result.title = media.title
      for (const item of plan.result.items) item.thumbnail ||= media.thumbnail
      return plan
    }
    const sources = new Map<string, DownloadSource>()
    const result: MediaResult = {
      id: randomUUID(), url, title: media.title, platform: platformOf(url), method: 'browser',
      items: assets.slice(0, 100).map(({ address, kind }, index) => {
        const id = String(index + 1)
        // Anything with a timeline goes to the engine, which knows how to resume and remux it; a
        // picture is a single GET and needs none of that.
        if (kind !== 'image') sources.set(id, { kind: 'engine', request: { operation: 'download', url: address, manifest: hls(address) || undefined, pageUrl: url, mediaTitle: media.title, cookies: media.cookies, headers: { Referer: media.url, 'User-Agent': media.userAgent } } })
        else sources.set(id, { kind: 'http', url: address, cookies: media.cookies, headers: { Referer: media.url, 'User-Agent': media.userAgent }, extension: /\.(png|webp|gif)(\?|$)/i.exec(address)?.[1] || 'jpg' })
        const player = kind === 'image' ? undefined : posterOf(address)
        return {
          id, title: player?.text || `${media.title}${assets.length > 1 ? ` · ${index + 1}` : ''}`, kind, formats: [],
          url: player?.link, thumbnail: kind === 'image' ? address : player?.poster || media.thumbnail,
        }
      }),
    }
    return { result, sources, catalog: new Map(result.items.map(item => [item.id, item])) }
  }
}
