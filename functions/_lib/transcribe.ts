import type { Env } from './types'
import { isAllowedCdn, json } from './lib'
import { requireVerified } from './guard'

/** Workers AI Whisper 单次输入上限约 25MB，留出安全余量 */
const MAX_AUDIO_BYTES = 24 * 1024 * 1024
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

  const chunks = splitChunks(clean, 1200)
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

/**
 * 视频语音转文案：拉取作品音视频直链，交给 Workers AI 的 Whisper 做语音识别。
 * 复用与 /api/parse 相同的人机验证，不提供任何免验证旁路。
 */
export async function handleTranscribe(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const denied = await requireVerified(request, env)
  if (denied) return denied

  let source = ''
  try {
    const body = (await request.json()) as { url?: unknown }
    source = typeof body.url === 'string' ? body.url.trim().slice(0, 2000) : ''
  } catch {
    return json({ error: '请求格式错误', error_kind: 'invalid_input' }, 400)
  }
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

  let upstream: Response
  try {
    upstream = await fetch(target.toString(), {
      headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/' },
      signal: AbortSignal.timeout(60_000),
    })
  } catch {
    return json({ error: '音频获取超时，请稍后重试', error_kind: 'network' }, 502)
  }
  if (!upstream.ok && upstream.status !== 206) {
    return json({ error: `音视频返回 HTTP ${upstream.status}`, error_kind: 'upstream_error' }, 502)
  }

  const declared = Number(upstream.headers.get('Content-Length') ?? 0)
  if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES) {
    return json({ error: '音视频超过 24MB，暂不支持转写', error_kind: 'too_large' }, 413)
  }

  const buffer = await upstream.arrayBuffer()
  if (buffer.byteLength > MAX_AUDIO_BYTES) {
    return json({ error: '音视频超过 24MB，暂不支持转写', error_kind: 'too_large' }, 413)
  }

  let output: { text?: string; segments?: Segment[] } | null = null
  try {
    output = (await env.AI.run(MODEL, {
      audio: toBase64(new Uint8Array(buffer)),
      language: 'zh',
      vad_filter: true,
      condition_on_previous_text: false,
    })) as { text?: string; segments?: Segment[] }
  } catch {
    return json({ error: '语音识别失败，请稍后重试', error_kind: 'ai_error' }, 502)
  }

  const text = await addPunctuation(env, (output?.text ?? '').trim(), output?.segments)
  if (!text) {
    return json(
      { error: '没有识别到语音内容（可能是纯音乐或无人声视频）', error_kind: 'empty_transcript' },
      422
    )
  }

  return json({ text, chars: text.length, model: MODEL })
}
