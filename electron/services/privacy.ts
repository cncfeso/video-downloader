import type { HistoryEntry, Job } from '../../shared/contracts'

// Only the origin is useful in diagnostics. A path or query may itself grant access.
export function sanitize(text: string): string {
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, value => {
      try { return new URL(value).origin } catch { return '[url]' }
    })
    .replace(/(https?%3a%2f%2f)[^\s"'<>]+/gi, '[url]')
    .replace(/([?&])[^#&\s"'<>]+=[^#&\s"'<>]*/g, '$1[redacted]')
    .replace(/((?:set-cookie|cookie|authorization|password|access_key|[\w.-]{0,48}token|[\w.-]{0,48}signature|sig|shareRedId|sessdata|bili_jct|csrf|w_rid|auth_key|x-amz-credential|x-goog-credential)["']?\s*[:=]\s*)[^\r\n]*/gi, '$1[redacted]')
}

function historyAddress(raw: string): string | undefined {
  try {
    const url = new URL(raw)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return
    const host = url.hostname
    const part = url.searchParams.get('p')
    if (/(^|\.)bilibili\.com$/.test(host) && /^\/(?:s\/)?video\/(?:BV[\da-z]+|av\d+)\/?$/i.test(url.pathname))
      return url.origin + url.pathname + (part && /^\d{1,6}$/.test(part) ? '?p=' + part : '')
    if (/(^|\.)(douyin|iesdouyin)\.com$/.test(host) && /^\/(?:share\/)?(?:video|note)\/\d+\/?$/.test(url.pathname))
      return url.origin + url.pathname
    if (/(^|\.)xiaohongshu\.com$/.test(host) && /^\/(?:explore|discovery\/item)\/[a-f0-9]{16,32}\/?$/i.test(url.pathname))
      return url.origin + url.pathname
    // Opaque CDN paths, short links, temporary share IDs and signed image URLs stay out of history.
    return url.origin
  } catch { return }
}

export function historyRecord(entry: HistoryEntry): HistoryEntry | undefined {
  const url = historyAddress(entry?.url)
  if (!url) return
  const site = new URL(url).hostname
  return { url, platform: site, title: site, count: Number(entry.count) || 1,
    parsedAt: /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(entry.parsedAt) ? entry.parsedAt : '' }
}

// Protect query-bearing addresses needed to resume an unfinished task, separately from history.
// The plaintext is only used by the main process. Unavailable OS storage never falls back to plaintext.
const LOCAL = 'private-link-v1:'
type Storage = Pick<Electron.SafeStorage, 'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'>

export class ResumeLinks {
  private sealed = new Map<string, string>()
  constructor(private storage: Storage) {}

  async prepare(url: string): Promise<void> {
    if (!url || !/[?#]/.test(url) || url === historyAddress(url) || this.sealed.has(url)) return
    try {
      if (await this.storage.isAsyncEncryptionAvailable()) {
        const content = await this.storage.encryptStringAsync(url)
        this.sealed.set(url, LOCAL + content.toString('base64'))
      }
    } catch { /* A transient link can still be used in the current session. */ }
  }

  async restore(jobs: Job[]): Promise<void> {
    for (const job of jobs) {
      if (job.status === 'completed') continue
      if (!job.url.startsWith(LOCAL)) { await this.prepare(job.url); continue }
      const stored = job.url
      try {
        if (stored.length === LOCAL.length || stored.length > 65536) throw new Error()
        const { result, shouldReEncrypt } = await this.storage.decryptStringAsync(Buffer.from(stored.slice(LOCAL.length), 'base64'))
        if (!historyAddress(result)) throw new Error()
        job.url = result
        if (shouldReEncrypt) await this.prepare(result)
        if (!this.sealed.has(result)) this.sealed.set(result, stored)
      } catch {
        job.status = 'failed'
        job.error = '无法恢复临时地址，请重新粘贴视频链接。'
      }
    }
  }

  snapshot(jobs: Job[]): Job[] {
    const active = new Set(jobs.filter(job => job.status !== 'completed').map(job => job.url))
    for (const url of this.sealed.keys()) if (!active.has(url)) this.sealed.delete(url)
    return jobs.map(job => this.forDisk(job))
  }

  private forDisk(job: Job): Job {
    const complete = job.status === 'completed'
    const url = complete ? historyAddress(job.url) || '' :
      /[?#]/.test(job.url) && job.url !== historyAddress(job.url) ? this.sealed.get(job.url) || LOCAL : job.url
    return { ...job, url, sourceUrl: undefined, thumbnail: job.coverOnly && !complete ? job.thumbnail : undefined,
      logs: job.logs.map(sanitize), warnings: job.warnings?.map(sanitize), error: job.error && sanitize(job.error) }
  }
}
