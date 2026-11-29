import type { Env } from './types'
import { isAllowedCdn, json } from './lib'
import { requireVerified } from './guard'

/** Workers AI Whisper 单次输入上限约 25MB，留出安全余量 */
const MAX_AUDIO_BYTES = 24 * 1024 * 1024
const MODEL = '@cf/openai/whisper-large-v3-turbo'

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

  let output: { text?: string } | null = null
  try {
    output = (await env.AI.run(MODEL, { audio: toBase64(new Uint8Array(buffer)) })) as { text?: string }
  } catch {
    return json({ error: '语音识别失败，请稍后重试', error_kind: 'ai_error' }, 502)
  }

  const text = (output?.text ?? '').trim()
  if (!text) {
    return json(
      { error: '没有识别到语音内容（可能是纯音乐或无人声视频）', error_kind: 'empty_transcript' },
      422
    )
  }

  return json({ text, chars: text.length, model: MODEL })
}
