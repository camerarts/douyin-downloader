import { useCallback, useEffect, useRef, useState } from 'react'

interface MediaData {
  type: 'video' | 'images'
  title: string
  author: string
  description: string
  cover: string
  videoUrl: string
  videoUrlAlt: string
  audioUrl: string
  images: string[]
  motionPhotos: { index: number }[]
  watermarkStatus: 'removed' | 'unknown'
}

interface ParseResult {
  provider: string
  resolvedUrl: string
  data: MediaData
}

type Phase = 'idle' | 'verifying' | 'parsing' | 'success' | 'error'

interface Config {
  turnstileRequired: boolean
  siteKey: string
}

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string
      reset: (widget?: string) => void
      remove: (widget?: string) => void
      execute: (widget?: string) => void
    }
  }
}

function downloadUrl(source: string, filename: string, inline = false) {
  return `/api/download?source=${encodeURIComponent(source)}&filename=${encodeURIComponent(filename)}${inline ? '&inline=1' : ''}`
}

function Icon({ name, size = 16 }: { name: 'sun' | 'moon' | 'copy' | 'check' | 'arrow' | 'link' | 'play' | 'image' | 'music' | 'zip' | 'close' | 'text'; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 20 20', 'aria-hidden': true } as const
  switch (name) {
    case 'sun':
      return <svg {...common}><circle cx="10" cy="10" r="3.6" fill="currentColor" /><g stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.3 4.3l1.4 1.4M14.3 14.3l1.4 1.4M4.3 15.7l1.4-1.4M14.3 5.7l1.4-1.4" /></g></svg>
    case 'moon':
      return <svg {...common}><path d="M16.5 12.3A7 7 0 0 1 7.7 3.5a.6.6 0 0 0-.8-.7 7.6 7.6 0 1 0 10.3 10.3.6.6 0 0 0-.7-.8z" fill="currentColor" /></svg>
    case 'copy':
      return <svg {...common}><rect x="7" y="7" width="9" height="10" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M13 5V4.2A1.2 1.2 0 0 0 11.8 3H4.2A1.2 1.2 0 0 0 3 4.2v8.6A1.2 1.2 0 0 0 4.2 14H5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
    case 'check':
      return <svg {...common}><path d="M4 10.5l3.5 3.5L16 5.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
    case 'arrow':
      return <svg {...common}><path d="M4 10h11M11 6l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>
    case 'link':
      return <svg {...common}><path d="M8 12a3 3 0 0 0 4.2 0l2.5-2.5a3 3 0 0 0-4.2-4.2L9.3 6.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /><path d="M12 8a3 3 0 0 0-4.2 0L5.3 10.5a3 3 0 0 0 4.2 4.2l1.2-1.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
    case 'play':
      return <svg {...common}><path d="M6 3.5v13a.7.7 0 0 0 1.1.6l10-6.5a.7.7 0 0 0 0-1.2l-10-6.5A.7.7 0 0 0 6 3.5z" fill="currentColor" /></svg>
    case 'image':
      return <svg {...common}><rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" /><circle cx="7" cy="8" r="1.5" fill="currentColor" /><path d="M3 14l4-4 3.5 3.5L13 11l4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" /></svg>
    case 'music':
      return <svg {...common}><path d="M8 15V5l9-2v10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /><circle cx="5.5" cy="15.5" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.6" /><circle cx="14.5" cy="13.5" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.6" /></svg>
    case 'zip':
      return <svg {...common}><path d="M10 2.5v11m0 0l-3.5-3.5M10 13.5l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /><path d="M3.5 14.5v2A1.5 1.5 0 0 0 5 18h10a1.5 1.5 0 0 0 1.5-1.5v-2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
    case 'close':
      return <svg {...common}><path d="M5 5l10 10M15 5L5 15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
    case 'text':
      return <svg {...common}><path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>
  }
}

export default function App() {
  const [input, setInput] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [error, setError] = useState('')
  const [result, setResult] = useState<ParseResult | null>(null)
  const [config, setConfig] = useState<Config>({ turnstileRequired: false, siteKey: '' })
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState('')
  const [packing, setPacking] = useState(false)
  const [packStatus, setPackStatus] = useState('')
  const [broken, setBroken] = useState<Record<number, boolean>>({})
  const [zoom, setZoom] = useState<number | null>(null)
  /** 正在保存的图片下标集合：给「保存」按钮即时反馈并防重复点击 */
  const [saving, setSaving] = useState<Record<number, boolean>>({})
  /** 视频语音转文案 */
  const [transcribing, setTranscribing] = useState(false)
  const [transcript, setTranscript] = useState('')
  const [transcriptErr, setTranscriptErr] = useState('')
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const attr = document.documentElement.getAttribute('data-theme')
    if (attr === 'light' || attr === 'dark') return attr
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })
  const turnstileRef = useRef<HTMLDivElement>(null)
  const widgetId = useRef<string | undefined>(undefined)
  const pendingToken = useRef('')
  /** 转写等非解析请求复用同一个 Turnstile 组件时的回调等待者 */
  const tokenWaiter = useRef<((token: string) => void) | null>(null)

  useEffect(() => {
    fetch('/api/config')
      .then((r) => (r.ok ? (r.json() as Promise<Config>) : null))
      .then((c) => { if (c) setConfig(c) })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (!config.turnstileRequired || !config.siteKey || !turnstileRef.current) return
    let cancelled = false
    const render = () => {
      if (cancelled || !turnstileRef.current || !window.turnstile || widgetId.current) return
      widgetId.current = window.turnstile.render(turnstileRef.current, {
        sitekey: config.siteKey,
        execution: 'execute',
        appearance: 'interaction-only',
        size: 'flexible',
        callback: (token: string) => {
          pendingToken.current = token
          // 转写等其它请求正在等待 token 时，优先交给它
          if (tokenWaiter.current) {
            const waiter = tokenWaiter.current
            tokenWaiter.current = null
            waiter(token)
            return
          }
          void submit(token)
        },
        'error-callback': () => {
          setBusy(false)
          setPhase('error')
          setError('安全验证失败，请重试')
        },
      })
    }
    if (window.turnstile) {
      render()
      return
    }
    const script = document.createElement('script')
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    script.async = true
    script.defer = true
    script.onload = render
    document.head.appendChild(script)
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config])

  const submit = useCallback(async (token = '') => {
    const text = input.trim()
    if (!text) {
      setPhase('error')
      setError('请先粘贴分享链接或文案')
      return
    }
    setBusy(true)
    setError('')
    setResult(null)
    setPhase(config.turnstileRequired && !token ? 'verifying' : 'parsing')
    try {
      const res = await fetch('/api/parse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Turnstile-Token': token } : {}),
        },
        body: JSON.stringify({ url: text }),
      })
      const payload = (await res.json().catch(() => ({}))) as Partial<ParseResult> & { error?: string }
      if (!res.ok || payload.error) {
        throw new Error(payload.error || `解析失败（HTTP ${res.status}）`)
      }
      setResult(payload as ParseResult)
      setBroken({})
      setCopied('')
      setTranscript('')
      setTranscriptErr('')
      setPhase('success')
    } catch (e) {
      setError(e instanceof Error ? e.message : '解析失败')
      setPhase('error')
    } finally {
      setBusy(false)
      if (config.turnstileRequired && window.turnstile && widgetId.current) {
        window.turnstile.reset(widgetId.current)
        pendingToken.current = ''
      }
    }
  }, [input, config.turnstileRequired])

  const onParse = () => {
    if (config.turnstileRequired) {
      setBusy(true)
      setPhase('verifying')
      if (window.turnstile && widgetId.current) window.turnstile.execute(widgetId.current)
      else setError('安全验证尚未就绪，请稍后再试')
      return
    }
    void submit('')
  }

  const copy = async (text: string, key: string) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      try { document.execCommand('copy') } catch { /* ignore */ }
      ta.remove()
    }
    setCopied(key)
    window.setTimeout(() => setCopied(''), 1800)
  }

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark'
    setTheme(next)
    document.documentElement.setAttribute('data-theme', next)
    try { localStorage.setItem('dy-theme', next) } catch { /* ignore */ }
  }

  /** 打包时取图：优先 CDN 直连（有 CORS），失败回退本站代理 */
  const fetchBlobWithFallback = async (url: string, filename: string): Promise<Blob> => {
    try {
      const direct = await fetch(url, { mode: 'cors' })
      if (direct.ok) return await direct.blob()
    } catch { /* 直连不可用则回退代理 */ }
    const proxied = await fetch(downloadUrl(url, filename, true))
    if (!proxied.ok) throw new Error(`下载失败（HTTP ${proxied.status}）`)
    return await proxied.blob()
  }

  const packAllImages = async () => {
    if (!d?.images?.length || packing) return
    setPacking(true)
    const total = d.images.length
    let cursor = 0
    let ok = 0
    let failed = 0
    setPackStatus(`准备中 · 共 ${total} 张`)
    try {
      // 按需加载，避免增大首屏体积
      const { default: JSZip } = await import('jszip')
      const zip = new JSZip()
      // 4 路并发，避免一次性打满连接；JPEG 已压缩，ZIP 用 STORE 更快
      const worker = async () => {
        while (cursor < total) {
          const i = cursor++
          setPackStatus(`正在获取 ${i + 1} / ${total}`)
          try {
            const blob = await fetchBlobWithFallback(d.images[i], `${i + 1}`)
            zip.file(`${String(i + 1).padStart(2, '0')}.jpg`, blob)
            ok++
          } catch {
            failed++
          }
        }
      }
      await Promise.all([worker(), worker(), worker(), worker()])
      if (!ok) throw new Error('所有图片获取失败，请稍后重试')
      setPackStatus('正在生成 ZIP…')
      const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' })
      const objectUrl = URL.createObjectURL(blob)
      const cleanTitle = (d.title || 'douyin').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 40)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = `${cleanTitle}_图集_${ok}张.zip`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)
      setPackStatus(failed ? `已完成 ${ok} 张，${failed} 张失败` : `已打包 ${ok} 张`)
    } catch (e) {
      setPackStatus(e instanceof Error ? e.message : '打包失败')
    } finally {
      setPacking(false)
      window.setTimeout(() => setPackStatus(''), 5000)
    }
  }

  const d = result?.data
  const caption = d?.description || d?.title || ''
  // 抖音接口里 title 常与文案相同，避免重复展示
  const heading = d?.title && d.title !== caption ? d.title : ''
  const busyLabel = busy ? (phase === 'verifying' ? '验证中…' : '解析中…') : '开始解析'
  const canClear = input.length > 0 && !busy

  /** 取 Turnstile token；未启用验证时返回空串 */
  const getTurnstileToken = async (): Promise<string> => {
    if (!config.turnstileRequired) return ''
    if (pendingToken.current) return pendingToken.current
    return await new Promise<string>((resolve) => {
      tokenWaiter.current = resolve
      if (window.turnstile && widgetId.current) window.turnstile.execute(widgetId.current)
      else resolve('')
    })
  }

  /** 视频转文案：把作品直链交给后端做语音识别 */
  const runTranscribe = async () => {
    if (!d?.videoUrl || transcribing) return
    setTranscribing(true)
    setTranscriptErr('')
    setTranscript('')
    try {
      const token = await getTurnstileToken()
      let payload: { text?: string; error?: string } = {}
      // 转写耗时较长（30 秒上下），网络抖动或站点发版瞬间可能中断，自动重试一次
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const ctrl = new AbortController()
          const timer = setTimeout(() => ctrl.abort(), 150_000)
          let res: Response
          try {
            res = await fetch('/api/transcribe', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(token ? { 'X-Turnstile-Token': token } : {}),
              },
              body: JSON.stringify({ url: d.videoUrl }),
              signal: ctrl.signal,
            })
          } finally {
            clearTimeout(timer)
          }
          payload = (await res.json().catch(() => ({}))) as { text?: string; error?: string }
          if (!res.ok || payload.error) throw new Error(payload.error || `转写失败（HTTP ${res.status}）`)
          break
        } catch (e) {
          // 只对「网络中断 / 超时」重试；服务端已明确返回的错误不重试
          const transient = e instanceof TypeError || (e as Error)?.name === 'AbortError'
          if (!transient || attempt === 1) throw e
          setTranscriptErr('网络中断，正在自动重试…')
          await new Promise((r) => setTimeout(r, 1200))
          setTranscriptErr('')
        }
      }
      setTranscript(payload.text ?? '')
    } catch (e) {
      const err = e as Error
      let msg = err?.message || '转写失败，请稍后重试'
      if (err?.name === 'AbortError') msg = '识别超时（视频较长），请稍后重试'
      else if (e instanceof TypeError) msg = '网络中断，已自动重试仍未成功，请稍后再试'
      setTranscriptErr(msg)
    } finally {
      setTranscribing(false)
      if (config.turnstileRequired && window.turnstile && widgetId.current) {
        window.turnstile.reset(widgetId.current)
        pendingToken.current = ''
      }
    }
  }

  const clearInput = () => {
    setInput('')
    setError('')
    setPhase('idle')
  }

  /** 图集灯箱：打开时锁滚动、ESC 关闭 */
  useEffect(() => {
    if (zoom === null) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setZoom(null) }
    window.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      window.removeEventListener('keydown', onKey)
    }
  }, [zoom])

  /**
   * 单张保存：浏览器原生 <a download> 要等代理拉完整张图才落盘，
   * 期间无反馈容易被连点。改为 fetch + 触发下载：
   * 立刻进入 saving 态（转圈+禁点），完成后恢复并短暂显示「已保存」。
   */
  const saveOne = async (i: number, src: string, title: string) => {
    if (saving[i]) return
    setSaving((p) => ({ ...p, [i]: true }))
    try {
      // 与打包同策略：先试 CDN 直连，失败回退本站代理
      const blob = await fetchBlobWithFallback(src, `${title || 'image'}_${i + 1}`)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${title || 'image'}_${i + 1}.jpg`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
      setCopied(`saved-${i}`)
    } catch {
      setCopied(`save-fail-${i}`)
    } finally {
      setSaving((p) => ({ ...p, [i]: false }))
      window.setTimeout(() => setCopied(''), 2200)
    }
  }

  return (
    <div className="app">
      <header className="top">
        <div className="top-in">
          <a className="logo" href="/" aria-label="抖音无水印下载 首页">
            <span className="logo-mark">DY</span>
            <span>抖音无水印</span>
          </a>
          <nav className="top-nav" aria-label="站点信息">
            <span className="status"><span className="status-dot" />免费 · 无需登录</span>
            <button type="button" className="icon-b" onClick={toggleTheme} aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} title={theme === 'dark' ? '浅色主题' : '深色主题'}>
              {theme === 'dark' ? <Icon name="sun" size={18} /> : <Icon name="moon" size={18} />}
            </button>
          </nav>
        </div>
      </header>

      <main className="main">
        <div className="columns">
          {/* ---------- 左：操作 + 媒体 ---------- */}
          <div className="col-stage">
            <section className="hero" aria-labelledby="hero-h">
              <p className="eyebrow">FREE · NO WATERMARK · NO LOGIN</p>
              <h1 id="hero-h">把喜欢的作品，<br />干干净净地留下来。</h1>
              <p className="lead">粘贴抖音分享链接或整段文案，解析无水印视频、图集与原声。不登录、不装 App、不花钱。</p>
            </section>

            <section className="install" aria-labelledby="input-h">
              <div className="install-head">
                <h2 className="install-h" id="input-h">粘贴分享内容</h2>
                <span className="install-note">支持短链 / 完整链接 / 整段文案</span>
              </div>
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="把抖音 App 里复制的整段分享文案粘到这里…"
                rows={4}
                aria-label="抖音分享链接或文案"
                spellCheck={false}
              />
              <div className="input-actions">
                <button type="button" className="btn" onClick={clearInput} disabled={!canClear} title="清空输入与结果">
                  <Icon name="close" size={14} /> 清空
                </button>
                <span className="input-hint"><Icon name="link" size={14} /> 例如 v.douyin.com/xxxxx/</span>
                <button type="button" className="btn btn-main btn-parse" onClick={onParse} disabled={busy}>
                  {busyLabel}
                  {!busy && <Icon name="arrow" size={17} />}
                </button>
              </div>
              {config.turnstileRequired && <div ref={turnstileRef} className="turnstile" />}
              {phase === 'error' && <div className="alert" role="alert">{error}</div>}
            </section>

            {phase === 'success' && d && (
              <section className="media" aria-labelledby="media-h">
                <div className="media-head">
                  <h2 className="install-h" id="media-h">解析结果</h2>
                  <span className="pill">{d.type === 'video' ? '视频' : `图集 · ${d.images.length} 张`}</span>
                </div>

                {d.type === 'video' && d.videoUrl && (
                  <div className="stage">
                    <video controls playsInline preload="metadata" poster={d.cover || undefined} src={downloadUrl(d.videoUrl, d.title || 'douyin-video', true)} />
                  </div>
                )}

                <div className="downloads">
                  {d.videoUrl && (
                    <a className="btn btn-main" href={downloadUrl(d.videoUrl, d.title || 'douyin-video')} download>
                      <Icon name="play" size={14} /> 下载无水印视频
                    </a>
                  )}
                  {d.videoUrlAlt && <a className="btn" href={downloadUrl(d.videoUrlAlt, `${d.title || 'video'}_备用`)} download>备用源</a>}
                  {d.audioUrl && (
                    <a className="btn" href={downloadUrl(d.audioUrl, `${d.title || 'audio'}_原声`)} download>
                      <Icon name="music" size={14} /> 原声 MP3
                    </a>
                  )}
                  {d.cover && <a className="btn" href={downloadUrl(d.cover, `${d.title || 'cover'}_封面`)} download><Icon name="image" size={14} /> 封面</a>}
                  {d.type === 'video' && d.videoUrl && (
                    <button type="button" className="btn" onClick={() => void runTranscribe()} disabled={transcribing}>
                      <Icon name="text" size={14} />
                      {transcribing ? '提取中…' : transcript ? '重新提取文案' : '提取文案'}
                    </button>
                  )}
                </div>

                {d.type === 'video' && (transcribing || transcript || transcriptErr) && (
                  <div className="transcript">
                    <div className="transcript-head">
                      <h3 className="transcript-h"><Icon name="text" size={15} /> 视频文案 · AI 转写</h3>
                      {transcript && (
                        <button
                          type="button"
                          className={`btn btn-s ${copied === 'transcript' ? 'is-done' : ''}`}
                          onClick={() => void copy(transcript, 'transcript')}
                        >
                          <Icon name={copied === 'transcript' ? 'check' : 'copy'} size={14} />
                          {copied === 'transcript' ? '已复制' : '复制文案'}
                        </button>
                      )}
                    </div>
                    {transcribing && (
                      <div className="transcript-loading"><span className="spin-dot" />正在识别语音并补全标点，长视频可能需要 20–40 秒…</div>
                    )}
                    {transcriptErr && <div className="alert" role="alert">{transcriptErr}</div>}
                    {transcript && <div className="transcript-body"><p>{transcript}</p></div>}
                  </div>
                )}

                {d.images.length > 0 && (
                  <div className="gallery">
                    <div className="gallery-head">
                      <h3 className="gallery-h">图集 · {d.images.length} 张</h3>
                      <button type="button" className="btn btn-main btn-s" onClick={() => void packAllImages()} disabled={packing}>
                        <Icon name="zip" size={15} />
                        {packing ? packStatus || '打包中…' : `一键下载全部 (${d.images.length})`}
                      </button>
                    </div>
                    {packing && <div className="pack-bar"><span /></div>}
                    <div className="grid">
                      {d.images.map((src, i) => (
                        <div className="tile" key={i}>
                          <img
                            src={broken[i] ? downloadUrl(src, `${d.title || 'image'}_${i + 1}`, true) : src}
                            onError={() => setBroken((prev) => (prev[i] ? prev : { ...prev, [i]: true }))}
                            alt={`第 ${i + 1} 张`}
                            loading={i < 5 ? 'eager' : 'lazy'}
                            decoding="async"
                            onClick={() => setZoom(i)}
                            className="tile-img"
                            title="点击查看大图"
                          />
                          <button
                            type="button"
                            className={`tile-save ${saving[i] ? 'is-saving' : ''} ${copied === `saved-${i}` ? 'is-done' : ''} ${copied === `save-fail-${i}` ? 'is-fail' : ''}`}
                            onClick={() => void saveOne(i, src, d.title)}
                            disabled={saving[i]}
                            aria-label={`保存第 ${i + 1} 张`}
                          >
                            {saving[i] ? '下载中…' : copied === `saved-${i}` ? '已保存' : copied === `save-fail-${i}` ? '失败，点重试' : '保存'}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <p className="expiry">CDN 直链约 5 分钟过期，请及时下载。</p>
              </section>
            )}
          </div>

          {/* ---------- 右：文案面板 ---------- */}
          <aside className="col-copy" aria-labelledby="copy-h">
            <div className="copy-panel">
              <div className="copy-head">
                <h2 className="install-h" id="copy-h">作品文案</h2>
                <span className="copy-badge">CAPTION</span>
              </div>

              {d ? (
                <>
                  <div className="copy-author">
                    <span className="avatar">{d.author ? d.author.slice(0, 1).toUpperCase() : 'DY'}</span>
                    <div>
                      <div className="author-name">{d.author ? `@${d.author}` : '抖音作品'}</div>
                      <div className="author-sub">{d.type === 'video' ? '视频作品' : `图集 · ${d.images.length} 张`}</div>
                    </div>
                  </div>

                  {heading && <h3 className="copy-title">{heading}</h3>}

                  <div className="caption-box">
                    <p>{caption || '（该作品没有文案）'}</p>
                  </div>

                  <div className="copy-actions">
                    <button type="button" className={`btn btn-main copy-btn ${copied === 'caption' ? 'is-done' : ''}`} onClick={() => void copy(caption, 'caption')} disabled={!caption}>
                      <Icon name={copied === 'caption' ? 'check' : 'copy'} size={15} />
                      {copied === 'caption' ? '已复制文案' : '一键复制文案'}
                    </button>
                    {heading && (
                      <button type="button" className={`btn copy-btn ${copied === 'title' ? 'is-done' : ''}`} onClick={() => void copy(heading, 'title')}>
                        <Icon name={copied === 'title' ? 'check' : 'copy'} size={15} />
                        {copied === 'title' ? '已复制标题' : '复制标题'}
                      </button>
                    )}
                  </div>

                  <dl className="copy-meta">
                    <div><dt>解析方式</dt><dd>自建匿名</dd></div>
                    <div><dt>水印状态</dt><dd>{d.watermarkStatus === 'removed' ? '已去除' : '未知'}</dd></div>
                    <div><dt>内容类型</dt><dd>{d.type === 'video' ? '视频' : '图集'}</dd></div>
                  </dl>
                  <p className="copy-foot">文案可直接粘贴到其它平台使用。</p>
                </>
              ) : (
                <div className="copy-empty">
                  <div className="empty-mark"><Icon name="copy" size={22} /></div>
                  <h3>文案会显示在这里</h3>
                  <p>解析作品后，标题与完整文案会自动呈现在右侧，点一下即可复制。</p>
                  <div className="empty-lines"><span /><span /><span /><span /></div>
                </div>
              )}
            </div>
          </aside>
        </div>
      </main>

      <footer className="foot">
        <span>仅供个人学习与研究使用 · 内容版权归平台及原作者所有</span>
        <span className="foot-right">免费 · 匿名 · 无水印</span>
      </footer>

      {zoom !== null && d && d.images[zoom] && (
        <div className="lightbox" role="dialog" aria-modal="true" aria-label={`第 ${zoom + 1} 张大图`} onClick={() => setZoom(null)}>
          <div className="lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <img
              src={broken[zoom] ? downloadUrl(d.images[zoom], `${d.title || 'image'}_${zoom + 1}`, true) : d.images[zoom]}
              alt={`第 ${zoom + 1} 张`}
              onClick={() => setZoom(null)}
            />
            <div className="lightbox-bar">
              <span className="lightbox-idx">{zoom + 1} / {d.images.length}</span>
              <button
                type="button"
                className={`lightbox-save ${saving[zoom] ? 'is-saving' : ''}`}
                disabled={saving[zoom]}
                onClick={(e) => { e.stopPropagation(); void saveOne(zoom, d.images[zoom], d.title) }}
              >
                {saving[zoom] ? '下载中…' : copied === `saved-${zoom}` ? '已保存' : '保存原图'}
              </button>
              <button type="button" className="lightbox-x" aria-label="关闭大图" onClick={() => setZoom(null)}>
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
