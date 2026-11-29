import type { Env } from './types'
import { isAllowedCdn, json } from './lib'
import { requireVerified } from './guard'
import { extractAudioTrack } from './mp4audio'
import { getSegment, markQuota, putSegment, quotaMessage, quotaResetAt, safeVideoId } from './cache'

/** Workers AI Whisper 单次输入上限约 25MB，留出安全余量 */
const MAX_AUDIO_BYTES = 8 * 1024 * 1024
const MAX_AUDIO_MB = Math.round(MAX_AUDIO_BYTES / 1048576)
/** 抽音轨时允许下载的原始视频上限：音轨通常只占 1/10，放宽后覆盖 10 分钟以上 */
// 抽轨按块读取，块尺寸随文件大小自适应，1GB 以内都能覆盖；再大则受边缘子请求总数限制
const MAX_VIDEO_BYTES = 1024 * 1024 * 1024
const MODEL = '@cf/openai/whisper-large-v3-turbo'

interface Segment {
  start: number
  end: number
  text?: string
}

/**
 * Whisper 对中文基本不输出标点，只按句读切段。
 * 这里用每个分段的起止时间还原停顿：长停 → 句号，中停 → 逗号，
 * 连续说话过长时按字数补逗号，问句尾补问号。纯本地规则，不改字、不额外调用模型。
 */
function punctuate(segments: Segment[] | undefined, fallback: string): string {
  const segs = (segments ?? []).filter((s) => (s.text ?? '').trim())
  if (!segs.length) return fallback.replace(/\s+/g, ' ').trim()

  const END = /[。！？；：，、…]$/
  let out = ''
  let sinceMark = 0

  for (let i = 0; i < segs.length; i++) {
    const text = (segs[i].text ?? '').trim()
    out += text
    sinceMark += text.length
    const next = segs[i + 1]

    if (!next) {
      out += END.test(text) ? '' : '。'
      break
    }
    if (END.test(text)) {
      sinceMark = 0
      continue
    }

    const gap = Math.max(0, next.start - segs[i].end)
    let mark = ''
    if (gap >= 1) mark = '。'
    else if (gap >= 0.35) mark = '，'
    else if (sinceMark >= 18) mark = '，'

    if (mark === '，' && /[吗呢么]$/.test(text)) mark = '？'
    else if (mark === '。' && /[吗呢]$/.test(text)) mark = '？'

    if (mark) {
      out += mark
      sinceMark = 0
    }
  }

  return out.replace(/[ \t]+/g, ' ').trim()
}

/* ---------------- 标点修复：Whisper 中文不吐标点，用轻量 LLM 补 ---------------- */

const PUNCT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
const PUNCT_SYS =
  '你是中文标点修复助手。用户会给一段语音识别出的中文文本，通常没有标点，只用空格断句。' +
  '请只补上合适的标点（，。？！、；：“”），并去掉多余空格。' +
  '严禁增删、改写、翻译任何汉字、数字、字母，也不要分段、不要解释。直接输出修复后的整段文本。'

/** 去掉空白与标点，用于校验模型没有增删改字 */
function plainChars(s: string): string {
  return s.replace(/[\s\p{P}\p{S}]/gu, '')
}

/** 按空格切块，每块不超过 limit 字，避免超长文本被模型截断 */
function splitChunks(raw: string, limit: number): string[] {
  const pieces = raw.split(/\s+/).filter(Boolean)
  const chunks: string[] = []
  let cur = ''
  for (const p of pieces) {
    if (cur && cur.length + p.length + 1 > limit) {
      chunks.push(cur)
      cur = p
    } else {
      cur = cur ? `${cur} ${p}` : p
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

/**
 * 只借用模型给出的「标点位置」，文字一律回填原文。
 * 模型偶尔会顺手改字（实测把「你们」写成「我们」），这样处理后内容不可能被改写。
 * 仅当字符数完全一致时才采用，否则返回 null 交给规则回退。
 */
function transplantPunct(orig: string, modelOut: string): string | null {
  const isPlain = (ch: string) => !/[\s\p{P}\p{S}]/u.test(ch)
  const a = plainChars(orig)
  const b = plainChars(modelOut)
  if (!a.length || a.length !== b.length) return null

  let res = ''
  let oi = 0
  for (const ch of modelOut) {
    if (!isPlain(ch)) {
      if (!/\s/.test(ch)) res += ch
      continue
    }
    res += a[oi] ?? ch
    oi++
  }
  return res.trim()
}

/** 单块标点修复；返回 null 表示不可信（模型改写/截断/异常），由调用方回退 */
async function punctuateChunk(env: Env, chunk: string): Promise<string | null> {
  if (!env.AI) return null
  try {
    const res = (await env.AI.run(PUNCT_MODEL, {
      messages: [
        { role: 'system', content: PUNCT_SYS },
        { role: 'user', content: chunk },
      ],
      max_tokens: 2048,
      temperature: 0,
    })) as { response?: string; choices?: { message?: { content?: string } }[] }
    const out = (res?.response ?? res?.choices?.[0]?.message?.content ?? '').trim()
    if (!out) return null
    return transplantPunct(chunk, out)
  } catch {
    return null
  }
}

/**
 * 先让模型补标点；任一块不可信就整体回退到「按停顿还原标点」的本地规则，
 * 保证文案内容永远不被改写。
 */
async function addPunctuation(env: Env, raw: string, segments?: Segment[]): Promise<string> {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (!clean) return ''

  // 每多一块就多一次子请求，长文案按 2400 字切，省下来的额度留给抽轨
  const chunks = splitChunks(clean, 2400)
  if (chunks.length > 1) {
    const parts = await Promise.race([
      Promise.all(chunks.map((c) => punctuateChunk(env, c))),
      new Promise<null>((r) => setTimeout(() => r(null), 45_000)),
    ])
    if (Array.isArray(parts) && parts.every((p): p is string => typeof p === 'string')) {
      return parts.join('')
    }
    return punctuate(segments, clean)
  }

  const one = await Promise.race([
    punctuateChunk(env, clean),
    new Promise<null>((r) => setTimeout(() => r(null), 45_000)),
  ])
  return one ?? punctuate(segments, clean)
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

/** Uint8Array -> base64，分块拼接避免超出函数参数上限 */
function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

interface Candidate {
  url: string
  kind: 'video' | 'video-low' | 'audio'
}

const KIND_LABEL: Record<Candidate['kind'] | 'extracted-audio', string> = {
  video: '原始清晰度',
  'video-low': '最低清晰度',
  audio: '原声音轨',
  'extracted-audio': '抽出的音轨',
}

type FetchOutcome = { ok: true; buffer: ArrayBuffer } | { ok: false; reason: 'too_large' | 'network' | string }

/** 拉取单个候选源；超限时立刻掐断连接，不把整个文件下载完才判断 */
async function fetchMedia(url: string): Promise<FetchOutcome> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/' },
      signal: AbortSignal.timeout(50_000),
    })
  } catch {
    return { ok: false, reason: 'network' }
  }
  if (!res.ok && res.status !== 206) {
    await res.body?.cancel().catch(() => {})
    return { ok: false, reason: `http_${res.status}` }
  }
  const declared = Number(res.headers.get('Content-Length') ?? 0)
  if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
    await res.body?.cancel().catch(() => {})
    return { ok: false, reason: 'too_large' }
  }
  const buffer = await res.arrayBuffer()
  if (buffer.byteLength > MAX_AUDIO_BYTES) return { ok: false, reason: 'too_large' }
  return { ok: true, buffer }
}

/**
 * 视频语音转文案：拉取作品音视频直链，交给 Workers AI 的 Whisper 做语音识别。
 * 复用与 /api/parse 相同的人机验证，不提供任何免验证旁路。
 *
 * 单次识别有体积上限（MAX_AUDIO_BYTES），超出时按「原始流 → 最低清晰度 → 原声音轨」依次降级，
 * 换更省流量的源继续转，避免长视频直接失败。
 */
const MEDIA_HEADERS = { 'User-Agent': UA, Referer: 'https://www.douyin.com/' }

/**
 * 视频语音转文案：拉取作品音视频直链，交给 Workers AI 的 Whisper 做语音识别。
 * 复用与 /api/parse 相同的人机验证，不提供任何免验证旁路。
 *
 * 响应是 NDJSON 流：每完成一段就推一行进度事件，最后一行是 done 或 error，
 * 这样前端可以显示「读到哪一步了」，而不是干等一个 30 秒的 JSON。
 * 前置校验（人机验证、域名白名单、AI 绑定）仍在流外，直接返回普通 JSON 错误。
 */
export async function handleTranscribe(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const denied = await requireVerified(request, env)
  if (denied) return denied

  let body: Record<string, unknown> | null = null
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return json({ error: '请求格式错误', error_kind: 'invalid_input' }, 400)
  }
  if (!body) return json({ error: '请求格式错误', error_kind: 'invalid_input' }, 400)

  const readUrl = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 2000) : '')
  const source = readUrl(body.url)
  const altUrl = readUrl(body.altUrl)
  const audioUrl = readUrl(body.audioUrl)
  const audioIsOriginal = body.audioIsOriginal === true
  const durationMs = typeof body.duration === 'number' && Number.isFinite(body.duration) ? body.duration : 0
  // 分段模式：前端按上一段返回的 nextByte 续传，每段只扫有限的字节量
  const fromByte = typeof body.fromByte === 'number' && body.fromByte > 0 ? Math.round(body.fromByte) : 0
  // 作品 ID：用作缓存键，同一作品重复转写不再消耗识别额度
  const videoId = safeVideoId(body.videoId)

  if (!source) return json({ error: '缺少音频地址', error_kind: 'invalid_input' }, 400)

  let target: URL
  try {
    target = new URL(source)
  } catch {
    return json({ error: '媒体地址无效', error_kind: 'invalid_input' }, 400)
  }
  if (!['https:', 'http:'].includes(target.protocol) || !isAllowedCdn(target.hostname)) {
    return json({ error: '不允许的资源域名', error_kind: 'forbidden_host' }, 400)
  }

  if (!env.AI) {
    return json(
      { error: '语音识别服务未启用：请在 Cloudflare 为项目绑定 Workers AI', error_kind: 'ai_unavailable' },
      503
    )
  }

  // 长视频若确认是原声，直接走音频轨：体积通常只有视频的几十分之一，快且识别更准
  const preferAudio = audioIsOriginal && durationMs > 5 * 60 * 1000
  const candidates: Candidate[] = []
  const push = (raw: string, kind: Candidate['kind']) => {
    if (!raw) return
    let u: URL
    try {
      u = new URL(raw)
    } catch {
      return
    }
    if (!['https:', 'http:'].includes(u.protocol) || !isAllowedCdn(u.hostname)) return
    if (candidates.some((c) => c.url === u.toString())) return
    candidates.push({ url: u.toString(), kind })
  }
  if (preferAudio) push(audioUrl, 'audio')
  push(source, 'video')
  push(altUrl, 'video-low')
  if (!preferAudio && audioIsOriginal) push(audioUrl, 'audio')

  // 闭包里 TS 无法沿用上面的 narrow，这里显式固化引用
  const ai = env.AI
  const encoder = new TextEncoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      const send = (obj: Record<string, unknown>) => {
        if (closed) return
        try {
          // 用 SSE 格式：Cloudflare 不会对 event-stream 做 gzip 合并，事件才能逐条下发
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
        } catch {
          closed = true
        }
      }
      const startedAt = Date.now()

      try {
        send({ step: 'probe', pct: 4, note: '获取直链' })

        // 1) 命中缓存：直接返回，既不抽音轨也不消耗 neurons
        const hit = await getSegment(env, videoId, fromByte)
        if (hit) {
          send({
            done: true,
            text: hit.text,
            chars: hit.text.length,
            source: 'cache',
            cached: true,
            truncated: hit.truncated,
            nextByte: hit.nextByte,
            totalBytes: hit.totalBytes,
            hasMore: hit.hasMore,
            ms: Date.now() - startedAt,
          })
          return
        }

        // 2) 额度已耗尽：立刻给提示，别让用户白等抽轨道的几十秒
        const resetAt = await quotaResetAt(env)
        if (resetAt) {
          send({ error: quotaMessage(resetAt), error_kind: 'quota', resetAt })
          return
        }

        let picked: {
          buffer: ArrayBuffer
          kind: Candidate['kind'] | 'extracted-audio'
          truncated?: boolean
          durationMs?: number
          nextByte?: number
          totalBytes?: number
          hasMore?: boolean
        } | null = null
        const rejected: string[] = []

        for (const c of candidates) {
          // 先尝试抽音轨：音轨一般只有视频体积的 1/10，同样的输入上限能覆盖久得多的视频。
          // 抽轨失败（非 AAC、moov 异常、不支持 Range）时退回整文件直送。
          if (c.kind !== 'audio') {
            const audio = await extractAudioTrack(c.url, {
              headers: MEDIA_HEADERS,
              maxFileBytes: MAX_VIDEO_BYTES,
              maxAudioBytes: MAX_AUDIO_BYTES,
              fromByte,
              segmented: true,
              onProgress: (p) =>
                send({
                  step: 'extract',
                  pct: 6 + Math.round(p.pct * 0.32),
                  note: `已抽取 ${(p.bytes / 1048576).toFixed(1)} MB 音轨`,
                }),
            }).catch(() => null)
            if (audio && audio.data.byteLength > 0) {
              picked = {
                buffer: audio.data.slice().buffer as ArrayBuffer,
                kind: 'extracted-audio',
                truncated: audio.truncated,
                durationMs: audio.durationMs,
                nextByte: audio.nextByte,
                totalBytes: audio.totalBytes,
                hasMore: audio.hasMore,
              }
              break
            }
            // 分段模式抽不到更多音频，说明已经到文件末尾，正常收尾
            if (fromByte > 0) {
              send({ done: true, text: '', chars: 0, source: 'extracted-audio', segmentEnd: true, hasMore: false, ms: Date.now() - startedAt })
              return
            }
          }

          send({ step: 'extract', pct: 38, note: '读取完整文件' })
          const got = await fetchMedia(c.url)
          if (got.ok) {
            picked = { buffer: got.buffer, kind: c.kind }
            break
          }
          if (got.reason === 'too_large') rejected.push(`${KIND_LABEL[c.kind]}超过 ${MAX_AUDIO_MB}MB`)
          else if (got.reason === 'network') rejected.push(`${KIND_LABEL[c.kind]}拉取超时`)
          else rejected.push(`${KIND_LABEL[c.kind]}返回 ${got.reason.replace('http_', 'HTTP ')}`)
        }

        if (!picked) {
          const allTooLarge = rejected.length > 0 && rejected.every((r) => r.includes(`${MAX_AUDIO_MB}MB`))
          send({
            error: allTooLarge
              ? `视频体积超出单次识别上限（${MAX_AUDIO_MB}MB），已依次尝试最低清晰度${audioIsOriginal ? '与原声音轨' : ''}仍无法转写。建议换更短的视频，或只截取前几分钟再试`
              : `音视频获取失败：${rejected[0] ?? '未知原因'}`,
            error_kind: allTooLarge ? 'too_large' : 'upstream_error',
            tried: rejected,
          })
          return
        }

        const buffer = picked.buffer
        const audioSec = (durationMs || picked.durationMs || 0) / 1000
        // Whisper 实测约 8.5 倍实时，长音频给不出真实百分比，用预计耗时让前端做插值
        const eta = audioSec > 0 ? Math.max(8, Math.round(audioSec / 8.5)) : 25
        send({
          step: 'transcribe',
          pct: 44,
          eta,
          totalBytes: picked.totalBytes ?? 0,
          note: `音频约 ${Math.round(audioSec)} 秒`,
        })

        let output: { text?: string; segments?: Segment[] } | null = null
        // 长音频识别要静默一两分钟，定时发心跳，避免前端把「没数据」判成超时
        let beat = 0
        const keepAlive = setInterval(() => {
          beat += 1
          send({ step: 'transcribe', pct: Math.min(88, 46 + beat * 3), eta, note: '识别中…' })
        }, 12_000)
        try {
          output = (await ai.run(MODEL, {
            audio: toBase64(new Uint8Array(buffer)),
            language: 'zh',
            vad_filter: true,
            condition_on_previous_text: false,
          })) as { text?: string; segments?: Segment[] }
        } catch (e) {
          // 免费额度耗尽会以 4006 / neurons 报错，单独给一句人话，别让用户以为是网站坏了
          const raw = String(e)
          const quota = /4006|neuron|daily free allocation/i.test(raw)
          // 打标后，同一天内后续请求会在入口就直接短路，不再白跑抽轨
          const until = quota ? await markQuota(env) : 0
          send({
            error: quota ? quotaMessage(until) : '语音识别失败，请稍后重试',
            error_kind: quota ? 'quota' : 'ai_error',
            resetAt: until,
          })
          return
        } finally {
          clearInterval(keepAlive)
        }

        send({ step: 'punctuate', pct: 90, note: '补全标点' })
        const text = await addPunctuation(env, (output?.text ?? '').trim(), output?.segments)
        if (!text) {
          send({ error: '没有识别到语音内容（可能是纯音乐或无人声视频）', error_kind: 'empty_transcript' })
          return
        }

        send({
          done: true,
          text,
          chars: text.length,
          model: MODEL,
          source: picked.kind,
          bytes: buffer.byteLength,
          truncated: picked.truncated === true,
          nextByte: picked.nextByte ?? 0,
          totalBytes: picked.totalBytes ?? 0,
          hasMore: picked.hasMore === true,
          ms: Date.now() - startedAt,
        })

        // 存下这一段，同一作品再点「提取文案」就不再花额度。
        // 只缓存在「已完成标点」的结果上，避免半成品文案被复用。
        await putSegment(env, videoId, fromByte, {
          text,
          nextByte: picked.nextByte ?? 0,
          hasMore: picked.hasMore === true,
          truncated: picked.truncated === true,
          totalBytes: picked.totalBytes ?? 0,
          at: Date.now(),
        })
      } catch {
        send({ error: '转写服务异常，请稍后重试', error_kind: 'internal' })
      } finally {
        closed = true
        try {
          controller.close()
        } catch {
          /* 客户端可能已断开 */
        }
      }
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  })
}
