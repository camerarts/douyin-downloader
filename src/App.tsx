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
  /** music 音轨是否为本作品原声（含人声），false 表示只是曲库 BGM */
  audioIsOriginal?: boolean
  /** 视频时长，毫秒 */
  duration?: number
  /** 抖音作品 ID：转写缓存按它归档，重复转写不消耗免费额度 */
  videoId?: string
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

/** 转写阶段，顺序即展示顺序 */
const STAGES = [
  { key: 'probe', label: '解析视频信息' },
  { key: 'extract', label: '抽取音轨' },
  { key: 'transcribe', label: '语音识别' },
  { key: 'punctuate', label: '补全标点' },
] as const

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

/* ---------- 转写结果本地缓存 ----------
 * 免费语音识别额度是按音频时长扣的（全站每天约 3.5 小时），
 * 同一个视频看第二遍完全没必要再识别一次：结果存在本地，点开秒出。
 * 服务端（KV）另有一层缓存，用于换设备/换浏览器时兜底。
 */
const TX_CACHE_PREFIX = 'dy.tx.v1.'
const TX_CACHE_TTL = 30 * 24 * 3600_000

function txCacheKey(videoId: string) {
  return `${TX_CACHE_PREFIX}${videoId}`
}

function readTxCache(videoId?: string): { text: string; cut: boolean; at: number } | null {
  if (!videoId) return null
  try {
    const raw = localStorage.getItem(txCacheKey(videoId))
    if (!raw) return null
    const v = JSON.parse(raw) as { text?: string; cut?: boolean; at?: number }
    if (!v?.text) return null
    const at = Number(v.at) || 0
    if (at && Date.now() - at > TX_CACHE_TTL) {
      localStorage.removeItem(txCacheKey(videoId))
      return null
    }
    return { text: v.text, cut: v.cut === true, at }
  } catch {
    return null
  }
}

function writeTxCache(videoId: string | undefined, text: string, cut: boolean) {
  if (!videoId || !text) return
  try {
    localStorage.setItem(txCacheKey(videoId), JSON.stringify({ text, cut, at: Date.now() }))
  } catch {
    /* 隐私模式或配额满：忽略，服务端缓存仍然可用 */
  }
}

/**
 * 播放器：主源加载失败时自动切备用清晰度，仍失败则提示改为下载观看。
 * 大视频的直链有时会因分段请求异常或签名过期而播不动，给一条退路总比黑屏好。
 */
function VideoStage({
  src,
  altSrc,
  poster,
  downloadHref,
}: {
  src: string
  altSrc?: string
  poster?: string
  downloadHref?: string
}) {
  const [current, setCurrent] = useState(src)
  const [dead, setDead] = useState(false)
  const triedAlt = useRef(false)

  const onError = () => {
    if (!triedAlt.current && altSrc && altSrc !== current) {
      triedAlt.current = true
      setCurrent(altSrc)
      return
    }
    setDead(true)
  }

  return (
    <>
      <div className="stage">
        <video
          key={current}
          controls
          playsInline
          preload="metadata"
          poster={poster || undefined}
          src={current}
          onError={onError}
        />
      </div>
      {dead && (
        <p className="stage-fallback">
          这个视频浏览器无法直接播放（常见于体积过大或直链过期）。
          {downloadHref ? (
            <>
              你可以<a href={downloadHref} download>下载到本地观看</a>。
            </>
          ) : null}
        </p>
      )}
    </>
  )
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
  /** 音频超出单次识别上限被截断，文案只覆盖前半段 */
  const [transcriptCut, setTranscriptCut] = useState(false)
  /** 本次文案来自缓存（没调用识别模型），用于展示「重新识别」入口 */
  const [transcriptCached, setTranscriptCached] = useState(false)
  /** 转写进度：后端用 NDJSON 流逐步推送当前阶段 */
  const [progress, setProgress] = useState<{ step: string; pct: number; note?: string; eta?: number }>({
    step: 'probe',
    pct: 0,
  })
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
      setTranscriptCut(false)
      setTranscriptCached(false)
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

  /**
   * 视频转文案：分段请求后端做识别。
   * 单次函数调用只有 2 秒 CPU 上限，长视频一次扫几百 MB 会被直接掐断，
   * 所以按文件字节偏移切片，每段只取十来分钟音频，前端循环拼出全文。
   *
   * 识别按音频时长扣免费额度，所以先查本地缓存；force=true 时才真的重新识别。
   */
  const runTranscribe = async (force = false) => {
    if (!d?.videoUrl || transcribing) return

    if (!force) {
      const cached = readTxCache(d.videoId)
      if (cached) {
        setTranscriptErr('')
        setTranscript(cached.text)
        setTranscriptCut(cached.cut)
        setTranscriptCached(true)
        setProgress({ step: 'done', pct: 100 })
        return
      }
    }

    setTranscribing(true)
    setTranscriptErr('')
    setTranscript('')
    setTranscriptCut(false)
    setTranscriptCached(false)
    setProgress({ step: 'probe', pct: 1, note: '准备中' })

    const MAX_SEGMENTS = 14
    let acc = ''
    let from = 0
    let covered = 0
    let total = 0
    let segBytes = 0
    let cut = false
    /** 只要有一段真的跑了识别，就不算「全部来自缓存」 */
    let fresh = false

    try {
      const token = await getTurnstileToken()

      for (let seg = 1; seg <= MAX_SEGMENTS; seg++) {
        // 段内百分比折算成「整段视频」的百分比：进度条只跟已覆盖的字节走，始终单调
        const base = total > 0 ? (covered / total) * 100 : 2
        const span = Math.min(100 - base, total > 0 && segBytes > 0 ? (segBytes / total) * 100 : 45)
        const label = seg > 1 ? `第 ${seg} 段 · ` : ''

        const ctrl = new AbortController()
        let idle: ReturnType<typeof setTimeout> | undefined
        const armIdle = () => {
          if (idle) clearTimeout(idle)
          idle = setTimeout(() => ctrl.abort(), 180_000)
        }
        const paint = (step: string, local: number, note?: string, eta?: number) => {
          const pct = Math.max(1, Math.min(99, Math.round(base + (local / 100) * span)))
          setProgress({ step, pct, note: label + (note ?? ''), eta })
        }

        let text = ''
        let nextByte = from
        let hasMore = false
        let cutSeg = false
        let streamErr = ''
        /** 本段是否直接命中服务端缓存（没有真正跑识别） */
        let segCached = false
        try {
          let res: Response | null = null
          for (let attempt = 0; attempt < 2; attempt++) {
            armIdle()
            try {
              res = await fetch('/api/transcribe', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(token ? { 'X-Turnstile-Token': token } : {}),
                },
                // 后端按「抽音轨 → 整文件 → 最低清晰度 → 原声音轨」降级，这里把备选源一并带上
                body: JSON.stringify({
                  url: d.videoUrl,
                  altUrl: d.videoUrlAlt,
                  audioUrl: d.audioUrl,
                  audioIsOriginal: d.audioIsOriginal === true,
                  duration: d.duration ?? 0,
                  fromByte: from,
                  videoId: d.videoId,
                }),
                signal: ctrl.signal,
              })
              break
            } catch (e) {
              // 只对「连不上」重试一次；已经开始收流就不再重来
              if (!(e instanceof TypeError) || attempt === 1) throw e
              await new Promise((r) => setTimeout(r, 1000))
            }
          }
          if (!res) throw new Error('转写失败，请稍后重试')
          if (!res.ok) {
            const bad = (await res.json().catch(() => ({}))) as { error?: string }
            throw new Error(bad.error || `转写失败（HTTP ${res.status}）`)
          }
          if (!res.body) throw new Error('当前浏览器不支持流式响应，请升级浏览器')

          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''

          const handleLine = (line: string) => {
            const trimmed = line.trim()
            if (!trimmed) return
            let evt: {
              step?: string
              pct?: number
              eta?: number
              note?: string
              done?: boolean
              error?: string
              text?: string
              truncated?: boolean
              nextByte?: number
              totalBytes?: number
              hasMore?: boolean
              cached?: boolean
            }
            try {
              evt = JSON.parse(trimmed)
            } catch {
              return
            }
            if (evt.totalBytes && evt.totalBytes > 0) total = evt.totalBytes
            if (evt.done) {
              text = evt.text ?? ''
              cutSeg = evt.truncated === true
              segCached = evt.cached === true
              if (typeof evt.nextByte === 'number' && evt.nextByte > nextByte) nextByte = evt.nextByte
              hasMore = evt.hasMore === true
              return
            }
            if (evt.error) {
              streamErr = evt.error
              return
            }
            if (evt.step) paint(evt.step, evt.pct ?? 0, evt.note, evt.eta)
          }

          for (;;) {
            armIdle()
            const { done, value } = await reader.read()
            if (done) break
            buf += decoder.decode(value, { stream: true })
            // SSE：事件之间用空行分隔，每行以 "data: " 开头
            let sep = buf.indexOf('\n\n')
            while (sep >= 0) {
              for (const line of buf.slice(0, sep).split('\n')) {
                if (line.startsWith('data:')) handleLine(line.slice(5))
              }
              buf = buf.slice(sep + 2)
              sep = buf.indexOf('\n\n')
            }
          }
          if (buf.trim()) {
            for (const line of buf.split('\n')) {
              if (line.startsWith('data:')) handleLine(line.slice(5))
            }
          }
        } finally {
          if (idle) clearTimeout(idle)
        }

        if (streamErr) throw new Error(streamErr)

        if (!segCached) fresh = true
        if (text) {
          acc += text
          setTranscript(acc)
        }
        if (cutSeg) cut = true

        const advanced = nextByte - from
        if (advanced > 0) {
          if (segBytes === 0) segBytes = advanced
          covered = Math.max(covered, nextByte)
          from = nextByte
        }
        // 没推进或已到文件尾就收工，避免原地打转
        if (!hasMore || advanced <= 0) break
        if (seg >= MAX_SEGMENTS) cut = true
      }

      if (!acc) throw new Error('没有识别到语音内容（可能是纯音乐或无人声视频）')
      setProgress({ step: 'done', pct: 100 })
      setTranscriptCut(cut)
      // 缓存下来：同一作品再点开就不用再烧额度
      writeTxCache(d.videoId, acc, cut)
      setTranscriptCached(!fresh)
    } catch (e) {
      const err = e as Error
      let msg = err?.message || '转写失败，请稍后重试'
      if (err?.name === 'AbortError') msg = '等待超时，请稍后重试或换更短的视频'
      else if (e instanceof TypeError) msg = '网络中断，请稍后再试'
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
                  <VideoStage
                    src={downloadUrl(d.videoUrl, d.title || 'douyin-video', true)}
                    altSrc={d.videoUrlAlt ? downloadUrl(d.videoUrlAlt, d.title || 'douyin-video', true) : undefined}
                    poster={d.cover}
                    downloadHref={downloadUrl(d.videoUrl, d.title || 'douyin-video')}
                  />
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
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void runTranscribe(Boolean(transcript))}
                      disabled={transcribing}
                    >
                      <Icon name="text" size={14} />
                      {transcribing ? '提取中…' : transcript ? '重新提取文案' : '提取文案'}
                    </button>
                  )}                </div>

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
                      <div className="tprog">
                        <div className="tprog-bar">
                          <span className="tprog-fill" style={{ width: `${Math.min(100, Math.max(3, progress.pct))}%` }} />
                        </div>
                        <ul className="tprog-list">
                          {STAGES.map((s, i) => {
                            const cur = Math.max(0, STAGES.findIndex((x) => x.key === progress.step))
                            const state = i < cur ? 'done' : i === cur ? 'active' : 'todo'
                            return (
                              <li key={s.key} className={`tprog-step is-${state}`}>
                                <span className="tprog-mark">
                                  {state === 'done' ? <Icon name="check" size={10} /> : state === 'active' ? <span className="tprog-pulse" /> : null}
                                </span>
                                <span className="tprog-label">{s.label}</span>
                                {state === 'active' && (progress.note || progress.step === 'transcribe') && (
                                  <span className="tprog-meta">
                                    {progress.step === 'transcribe' ? `${Math.round(progress.pct)}%` : progress.note}
                                  </span>
                                )}
                              </li>
                            )
                          })}
                        </ul>
                      </div>
                    )}
                    {transcriptErr && <div className="alert" role="alert">{transcriptErr}</div>}
                    {transcriptCached && (
                      <div className="transcript-note">以上为上次的识别结果，直接复用未消耗识别额度 · 如需最新内容请点「重新提取文案」</div>
                    )}
                    {transcriptCut && <div className="transcript-note">视频较长，超出单次识别上限，以上文案可能不完整</div>}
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
