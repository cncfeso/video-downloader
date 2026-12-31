import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import path from 'node:path'
import type { Job, CommandInput } from '../../shared/contracts'
import { publicationDate } from '../../shared/filenames'
import { Engine, redact } from './engine'
import type { ParsePlan } from './parser'
import type { Store } from './store'
import { logger } from './log'

const log = logger('tasks')
type NativeJob = Job & { retryAt?: number; cleaning?: boolean }
type Result = { url?: string; jobs?: NativeJob[]; visible?: number; run?: { ticket: string; dir: string }; completed?: boolean; added?: number; abort?: boolean; format?: string }
type Reply = { resolve: (value: Result) => void; reject: (failure: Error) => void }

// This pipe is private to the application. The renderer receives only Controller.state().
class Session {
  private process: ChildProcessWithoutNullStreams
  private waiting: Reply[] = []
  private finished = false
  readonly closed: Promise<void>

  constructor(binary: string) {
    const child = this.process = spawn(binary, ['--session'], { shell: false, windowsHide: true, stdio: 'pipe' })
    const broken = () => {
      this.finished = true
      for (const request of this.waiting.splice(0)) request.reject(new Error('本地引擎已停止，请重新打开应用。'))
    }
    this.closed = new Promise<void>(resolve => child.once('close', () => { broken(); resolve() }))
    child.once('error', broken)
    child.stdin.on('error', broken)
    child.stderr.resume()
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      const next = this.waiting.shift()
      if (!next) return
      try {
        const reply = JSON.parse(line)
        if (reply.kind === 'result') next.resolve(reply.result)
        else next.reject(new Error(reply.message || '操作失败，请重试。'))
      } catch { next.reject(new Error('无法读取本地引擎的结果。')) }
    })
  }
  send(input: unknown): Promise<Result> {
    if (this.finished) return Promise.reject(new Error('本地引擎已停止，请重新打开应用。'))
    const data = JSON.stringify(input)
    if (Buffer.byteLength(data) > 30 * 1024 * 1024) return Promise.reject(new Error('任务数据过大，请清理旧任务。'))
    return new Promise((resolve, reject) => {
      this.waiting.push({ resolve, reject })
      this.process.stdin.write(data + '\n')
    })
  }
  async close(): Promise<void> {
    this.process.stdin.end()
    const timer = setTimeout(() => this.process.kill(), 3000)
    try { await this.closed } finally { clearTimeout(timer) }
  }
}

// Rust owns the state transitions, format lock, retry deadlines, cancellation and publication.
// This adapter binds the browser session, OS-protected storage, notifications and worker lifetime.
export class NativeTasks {
  private session: Session
  private visible?: NativeJob
  private running?: { ticket: string; cancel: AbortController; done: Promise<void> }
  private timer?: NodeJS.Timeout
  private prepared?: { plan: ParsePlan; id: string; expires: number }
  private stopping = false

  constructor(private store: Store, private engine: Engine,
    private resolve: (job: Job, signal: AbortSignal) => Promise<ParsePlan>,
    private changed: () => void, private completed: (job: Job) => void) {
    this.session = new Session(engine.binary)
  }
  get visibleJob() { return this.visible }
  private async apply(input: unknown): Promise<Result> {
    const response = await this.session.send(input)
    if (response.jobs) {
      this.store.data.jobs = response.jobs
      this.visible = typeof response.visible === 'number' ? response.jobs[response.visible] : undefined
      this.store.save()
      this.changed()
    }
    return response
  }
  async normalize(input: string): Promise<string> {
    const { url } = await this.session.send({ op: 'normalize', input })
    if (!url) throw new Error('请重新复制完整的视频链接。')
    return url
  }
  async restore() { await this.apply({ op: 'restore', jobs: this.store.data.jobs }) }
  async enqueue(plan: ParsePlan, selection: CommandInput<'media:download'>): Promise<number> {
    if (this.stopping) return 0
    const response = await this.apply({ op: 'enqueue', result: plan.result, selection, settings: this.store.data.settings })
    if (response.added && this.visible) {
      this.prepared = { plan, id: this.visible.id, expires: (plan.resolvedAt || Date.now()) + 120_000 }
      this.pump()
    }
    return response.added || 0
  }
  async action(id: string, action: string): Promise<void> {
    const response = await this.apply({ op: 'action', id, action })
    clearTimeout(this.timer)
    if (response.abort) this.running?.cancel.abort()
    if (action === 'cancel') this.prepared = undefined
    this.pump()
  }
  pump(): void {
    if (this.stopping || this.running) return
    clearTimeout(this.timer)
    void this.apply({ op: 'pump' }).then(({ run }) => {
      const job = this.visible
      if (!job || this.stopping) return
      if (job.retryAt) {
        this.timer = setTimeout(() => this.pump(), Math.max(1, job.retryAt - Date.now()))
      } else if (run) {
        const cancel = new AbortController()
        const done = this.work(job, run, cancel.signal).catch(error => {
          log.warn('任务未完成', redact(String(error)))
        }).finally(() => {
          if (this.running?.ticket === run.ticket) this.running = undefined
          if (this.visible?.status === 'queued' || this.visible?.retryAt) this.pump()
        })
        this.running = { ticket: run.ticket, cancel, done }
      }
    }).catch(error => log.warn('任务引擎不可用', redact(String(error))))
  }
  private async work(job: Job, run: { ticket: string; dir: string }, signal: AbortSignal): Promise<void> {
    const prepared = this.prepared
    this.prepared = undefined
    let file: string | undefined
    let failure: { retry: boolean; error: string } | undefined
    try {
      const plan = prepared?.id === job.id && prepared.expires > Date.now() ? prepared.plan : await this.resolve(job, signal)
      signal.throwIfAborted()
      const item = plan.result.items[0]
      const source = item && plan.sources.get(item.id)
      if (!source || source.kind === 'collection' || plan.result.items.length !== 1) throw new Error('视频信息已变化，请重新解析。')
      const { format } = await this.session.send({ op: 'select', ticket: run.ticket, id: job.id, item })
      signal.throwIfAborted()
      const request = source.kind === 'engine' ? { ...source.request, info: source.resolvedInfo || source.request.info }
        : { url: source.url, cookies: source.cookies, headers: source.headers }
      const output = await this.engine.request<{ files: string[]; verified: boolean }>({
        ...request, operation: 'download', format, timeout: this.store.data.settings.timeout,
        output: path.join(run.dir, 'media.%(ext)s'),
      }, signal, event => {
        if (this.visible?.id === job.id && this.visible.status === 'running' && typeof event.progress === 'number') {
          this.visible.progress = event.progress
          this.changed()
        }
      })
      signal.throwIfAborted()
      if (!output.verified || output.files.length !== 1) throw new Error('视频完整性检查未通过。')
      file = output.files[0]
    } catch (error) {
      const retry = (error as { retryable?: boolean })?.retryable === true
      failure = { retry, error: redact(error instanceof Error ? error.message : '下载未完成，请重试。') }
    }
    if (this.stopping) return
    const result = await this.apply({ op: 'settle', ticket: run.ticket, file, localDate: publicationDate(job.publishedAt), ...failure })
    if (result.completed && this.visible) this.completed(this.visible)
  }
  async stop(): Promise<void> {
    this.stopping = true
    clearTimeout(this.timer)
    this.running?.cancel.abort()
    try {
      await this.apply({ op: 'stop' })
    } finally {
      await this.running?.done
      await this.session.close()
    }
  }
}
