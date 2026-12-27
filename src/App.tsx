import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowDown, ClipboardPaste, Film, FolderOpen, Play, RotateCcw, ShieldCheck, X } from 'lucide-react'
import type { DesktopState, Command, CommandInput, Format, Job, JobFile, Settings } from '../shared/contracts'
import type { SubscriptionCandidate } from '../shared/subscriptions'
import { version } from '../package.json'
import { formatBytes } from './lib/utils'
import './downloader.css'

export type Send = <C extends Command>(command: C, input: CommandInput<C>) => Promise<false | {
  settings?: Settings; directory?: string; subscriptionCandidate?: SubscriptionCandidate; added?: number; files?: JobFile[];
  document?: import('../shared/processing').ProcessingDocument
}>

const platforms = ['抖音', '哔哩哔哩', '微信视频号', '小红书']
const platformNames: Record<string, string> = { Bilibili: '哔哩哔哩', XiaoHongShu: '小红书', Douyin: '抖音' }
const jobStatus: Record<Job['status'], string> = {
  queued: '等待下载', running: '正在下载', completed: '下载完成',
  paused: '下载暂停', cancelled: '已取消', failed: '下载失败',
}
const yuanbao = 'https://yuanbao.tencent.com'

function formatOption(format: Format): string {
  const resolution = format.height && !/\d{3,4}p/i.test(format.label) ? `${format.height}p` : ''
  const size = format.size && Number.isFinite(format.size) && format.size > 0 ? `约 ${formatBytes(format.size)}` : '大小未知'
  return [format.label, resolution, size, format.source === 'watermarked' ? '带水印' : ''].filter(Boolean).join(' · ')
}

function RetryNotice({ at }: { at: number }) {
  const [seconds, setSeconds] = useState(() => Math.max(0, Math.ceil((at - Date.now()) / 1000)))
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.max(0, Math.ceil((at - Date.now()) / 1000))), 1000)
    return () => window.clearInterval(timer)
  }, [at])
  return <span>{seconds > 0 ? `${seconds} 秒后自动重试` : '正在准备重试…'}</span>
}

export default function App() {
  const [state, setState] = useState<DesktopState>()
  const accept = useCallback((next: DesktopState) => {
    setState(previous => !previous || next.revision > previous.revision ? next : previous)
  }, [])
  const [input, setInput] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [choice, setChoice] = useState<{ result?: string; format?: string }>({})
  const [approved, setApproved] = useState('')
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState('')
  const [playbackFailure, setPlaybackFailure] = useState<string>()
  const prompted = useRef('')
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const privacy = useRef<HTMLDialogElement>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [privacyMessage, setPrivacyMessage] = useState('')
  const [savingHistory, setSavingHistory] = useState<boolean>()

  const send: Send = useCallback(async (command, data) => {
    setError('')
    try {
      const reply = await window.desktopApi.command(command, data)
      if (reply.ok) {
        accept(reply.state)
        return { settings: reply.state.settings, directory: reply.directory, added: reply.added }
      }
      setError(reply.message)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
    return false
  }, [accept])

  useEffect(() => {
    const unsubscribe = window.desktopApi.subscribe(accept)
    void send('state:get', null)
    return unsubscribe
  }, [accept, send])

  const currentInput = input.trim() === submitted
  const parse = currentInput ? state?.parse : undefined
  const result = parse?.result
  const item = result?.items.find(entry => entry.kind === 'video')
  const activeChoice = choice.result === result?.id ? choice : {}
  const formats = item?.formats.filter(format => !format.audioOnly) || []
  const selected = formats.find(format => format.id === activeChoice.format)
    || formats.find(format => format.source === 'original')
    || formats[0]
  const confirmation = result && item && selected ? [result.id, item.id, selected.id].join('/') : ''
  const job = state?.jobs[0]
  const transferring = job?.status === 'queued' || job?.status === 'running'
  const busy = downloading || transferring || job?.status === 'paused' || Boolean(job?.retryAt || job?.cleaning)
  const preview = item && state?.preview?.itemId === item.id ? state.preview : undefined
  const previewUrl = preview?.status === 'ready' && preview.url?.startsWith('galaxy-media://preview/') ? preview.url : undefined
  const previewError = preview?.status === 'error' ? preview.message || '无法载入预览，请重试。'
    : preview?.status === 'ready' && (!previewUrl || playbackFailure === previewUrl) ? '无法播放此预览，请重试。' : ''
  const loginUrl = parse?.loginUrl
  const channelsLogin = Boolean(loginUrl?.startsWith(yuanbao + '/'))

  useEffect(() => {
    if (parse?.status !== 'needs-login' || !channelsLogin || !loginUrl || prompted.current === submitted) return
    prompted.current = submitted
    void send('browser:login', { url: loginUrl })
  }, [parse?.status, channelsLogin, loginUrl, send, submitted])

  function closePreview() {
    if (state?.preview) void send('preview:close', null)
  }

  function openPreview() {
    if (!result || !item) return
    setPlaybackFailure(undefined)
    void send('media:preview', { resultId: result.id, itemId: item.id })
  }

  function submit(value: string) {
    const text = value.trim()
    if (text.length > 8192) {
      closePreview()
      setInput(''); setSubmitted('')
      if (state?.parse.status === 'parsing') void send('media:cancel', null)
      setError('文案过长，请只复制一个视频地址。')
      return
    }
    if (!text) return
    if (text === submitted && state?.parse.status === 'parsing') { setInput(text); return }
    setState(previous => previous && { ...previous, preview: undefined, parse: { status: 'parsing' } })
    setInput(text)
    setSubmitted(text)
    setChoice({})
    setApproved('')
    prompted.current = ''
    void send('media:parse', { url: text, single: true })
  }

  async function paste() {
    try {
      const reply = await window.desktopApi.command('clipboard:read', null)
      if (!reply.ok) { setError(reply.message); return }
      if (reply.clipboardText?.trim()) submit(reply.clipboardText)
      else { setError('剪贴板里没有可粘贴的文字。'); inputRef.current?.focus() }
    } catch {
      setError('读取剪贴板失败。可以在输入框直接粘贴。')
      inputRef.current?.focus()
    }
  }

  async function download() {
    if (!item || !result || !selected || busy || downloading) return
    if (selected.source !== 'original' && approved !== confirmation) {
      setApproved(confirmation)
      return
    }
    setDownloading(true)
    try {
      const reply = await send('media:download', { resultId: result.id, itemIds: [item.id], format: selected.id, strictFormat: true, kinds: ['video'], includeSubtitles: false, subtitles: 'off' })
      if (reply && reply.added === 0) setError('已有任务在下载或等待重试，请先处理下方的任务。')
    } finally {
      setDownloading(false)
      setApproved('')
    }
  }

  const hasConfirmation = approved && approved === confirmation
  const canSignIn = parse?.verify || parse?.status === 'needs-login'
  return (
    <main className="video-app">
      <header className="app-masthead">
        <img className="app-icon" src="./tray.png" alt="" />
        <div><h1>视频下载器</h1><p>粘贴分享链接，预览并保存视频</p></div>
        <div className="app-actions">
          <span className="app-version">V{version}</span>
          <button className="privacy-button" aria-label="隐私设置" title="隐私设置" type="button" disabled={!state}
            onClick={() => { setConfirmClear(false); setPrivacyMessage(''); privacy.current?.showModal() }}>
            <ShieldCheck size={19} />
          </button>
        </div>
      </header>

      <dialog ref={privacy} className="privacy-dialog" aria-labelledby="privacy-title">
        <div className="section-line">
          <h2 id="privacy-title">隐私设置</h2>
          <button type="button" className="privacy-button" aria-label="关闭隐私设置" onClick={() => privacy.current?.close()}><X size={18} /></button>
        </div>
        <label className="privacy-choice">
          <input type="checkbox" disabled={savingHistory !== undefined} checked={savingHistory ?? state?.settings.keepHistory ?? false} onChange={async event => {
            const enabled = event.target.checked
            setSavingHistory(enabled)
            setConfirmClear(false)
            const ok = await send('history:toggle', { enabled })
            setSavingHistory(undefined)
            setPrivacyMessage(ok ? enabled ? '已开启解析记录。' : '已停止记录。之前的记录可以单独清空。' : '设置保存失败，请重试。')
          }} />
          保存解析记录
        </label>
        <p>仅在本机保留最近 50 条记录。记录只包含站点、可识别的作品编号、数量和时间，不保存临时链接参数或封面地址。</p>
        <div className="privacy-clear">
          <span>已有 {state?.historyCount ?? 0} 条记录</span>
          <button type="button" className="tool-button" disabled={!state?.historyCount} onClick={async () => {
            if (!confirmClear) { setConfirmClear(true); setPrivacyMessage('只清空解析记录，保留下载任务和文件。'); return }
            const ok = await send('history:clear', null)
            setPrivacyMessage(ok ? '解析记录已清空。' : '清空失败，请重试。')
            setConfirmClear(false)
          }}>{confirmClear ? '确认清空' : '清空记录'}</button>
        </div>
        <p className="privacy-status" role="status">{privacyMessage}</p>
      </dialog>

      <form className="share-form" onSubmit={event => { event.preventDefault(); submit(input) }}>
        <label htmlFor="media-url">分享链接</label>
        <div className="share-controls">
          <textarea id="media-url" ref={inputRef} rows={2} maxLength={8192} value={input}
            placeholder="在这里粘贴链接或整段分享文案"
            onChange={event => {
              setInput(event.target.value)
              if (currentInput && parse?.status === 'parsing') void send('media:cancel', null)
              else closePreview()
            }}
            onPaste={event => { const value = event.clipboardData.getData('text'); if (value.trim()) { event.preventDefault(); submit(value) } }}
            onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(input) } }} />
          <button className="tool-button paste-button" type="button" onClick={() => void paste()}><ClipboardPaste size={17} />粘贴</button>
          {parse?.status === 'parsing'
            ? <button className="tool-button" type="button" onClick={() => void send('media:cancel', null)}>取消</button>
            : <button className="tool-button primary" type="submit" disabled={!input.trim() || !state}>解析</button>}
        </div>
        <p className="share-support">支持 {platforms.join('、')}</p>
      </form>

      <section className="result-layout" aria-label="解析结果">
        <div className="preview-column">
          <div className="section-line">
            <h2>视频预览</h2>
            {preview && <button className="text-button" type="button" onClick={closePreview}><X size={15} />关闭预览</button>}
          </div>
          <div className="video-screen">
            {previewUrl && !previewError
              ? <video className="native-preview" key={previewUrl} src={previewUrl} controls controlsList="nodownload" autoPlay playsInline aria-label="视频预览播放器" onError={() => setPlaybackFailure(previewUrl)} />
              : <>
                {!preview && item?.thumbnail && <img key={item.thumbnail} className="video-poster" src={item.thumbnail} alt="" referrerPolicy="no-referrer" onError={event => { event.currentTarget.style.display = 'none' }} />}
                {previewError
                  ? <button className="tool-button" type="button" onClick={openPreview}><RotateCcw size={15} />重试预览</button>
                  : preview?.status === 'loading'
                    ? <span className="screen-placeholder" role="status">正在载入预览…</span>
                    : item
                      ? <button className="play-button" type="button" aria-label="播放预览" onClick={openPreview}><Play size={26} fill="currentColor" /></button>
                      : <span className="screen-placeholder"><Film size={34} strokeWidth={1.35} />{parse?.status === 'parsing' ? '正在解析链接…' : '视频将在这里显示'}</span>}
              </>}
          </div>
          {previewUrl && !previewError && preview?.clip && <p className="muted-copy">这里播放预览片段，下载保存完整视频。</p>}
          {previewError && <p className="preview-feedback" role="status">{previewError}</p>}
        </div>

        <div className="details-column">
          <div className="section-line"><h2>下载视频</h2>{result && <span className="platform-badge">{platformNames[result.platform] || result.platform}</span>}</div>
          {item && result ? <>
            <h3 className="video-title" title={item.title}>{item.title}</h3>
            {selected && item.wall !== 'purchase' && item.wall !== 'encrypted' ? <>
            <label className="select-field">清晰度
              <select aria-label="清晰度" value={selected.id} onChange={event => { setApproved(''); setChoice({ result: result.id, format: event.target.value }) }}>
                {formats.map(format => <option key={format.id} value={format.id}>{formatOption(format)}</option>)}
              </select>
            </label>
            {hasConfirmation && <p className="download-note" role="status">{selected?.source === 'watermarked' ? '这个来源带有水印。' : '这个来源的水印状态未确认。'}再点一次可保存当前版本。</p>}
            <button className="tool-button primary download-button" type="button" onClick={() => void download()} disabled={busy}><ArrowDown size={19} />{hasConfirmation ? '确认下载' : '下载'}</button>
            </> : <p className="muted-copy" role="status">{item.wall === 'encrypted' ? '无法下载加密视频。' : item.wall === 'purchase' ? '该视频需要购买，无法直接下载。' : '没有可下载的视频流，请检查作品权限或重新解析链接。'}</p>}
          </> : <p className="muted-copy">{result ? '这条分享没有可下载的视频。' : '解析完成后，可在这里选择清晰度。'}</p>}
        </div>
      </section>

      {(error || parse?.message) && <div className="notice" role="alert">
        <span>{error || parse?.message}</span>
        {canSignIn && <button className="tool-button" type="button" onClick={() => void send('browser:login', { url: loginUrl || '' })}>{channelsLogin ? '扫码登录元宝' : parse?.verify ? '打开验证页' : '打开登录页'}</button>}
      </div>}

      {job && <section className="job-strip" data-compact={job.status === 'completed' || job.status === 'cancelled' || job.status === 'paused'} aria-label="最近下载">
        <div className="job-description"><strong role="status">{job.cleaning ? '正在取消下载…' : job.retryAt ? '等待重试' : jobStatus[job.status]}</strong><span title={job.title}>{job.title}</span></div>
        {job.retryAt && <RetryNotice key={job.retryAt} at={job.retryAt} />}
        {transferring && <><progress aria-label="下载进度" value={job.progress} max={1} /><span className="percent">{Math.floor(job.progress * 100)}%</span></>}
        {job.status === 'failed' && job.error && <span className="job-error">{job.error}</span>}
        <div className="job-buttons">
          {job.status === 'completed' && <button className="tool-button" type="button" onClick={() => void send('jobs:action', { id: job.id, action: 'reveal' })}><FolderOpen size={16} />打开文件位置</button>}
          {(transferring || job.retryAt || job.status === 'paused') && <button className="tool-button" type="button" onClick={() => void send('jobs:action', { id: job.id, action: 'cancel' })}>取消下载</button>}
          {!job.cleaning && (job.status === 'cancelled' || job.status === 'failed' || job.status === 'paused') && <button className="tool-button" type="button" onClick={() => void send('jobs:action', { id: job.id, action: job.status === 'paused' ? 'resume' : 'retry' })}><RotateCcw size={15} />{job.retryAt ? '立即重试' : job.status === 'paused' ? '继续下载' : '重试'}</button>}
        </div>
      </section>}

      <footer className="app-footer">
        <span className="save-path" title={state?.settings.downloadDirectory}><FolderOpen size={16} /><span>{state?.settings.downloadDirectory || '正在读取保存位置…'}</span></span>
        <button className="text-button" type="button" disabled={!state} onClick={() => void send('settings:directory', null)}>更改保存位置</button>
      </footer>
    </main>
  )
}
