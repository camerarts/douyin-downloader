import type { Env } from './types'

/**
 * Workers AI 的免费额度是「账号每天 10,000 neurons」，折算约 3.5 小时音频，
 * 且跟具体脚本无关——额度烧完，所有转写请求都会返回 4006。
 *
 * 这里做两件与额度直接相关的事：
 * 1. 结果缓存：同一作品（按作品 ID + 分段起点）只识别一次，回头再看直接复用；
 * 2. 额度打标：一旦撞上 4006，记下「恢复时间」，后续请求立刻给出提示，
 *    不用先抽几百 MB 音轨、等半分钟再报错。
 */

/** 分段结果缓存：7 天。抖音直链会过期，但文案本身跟直链无关 */
const SEG_TTL = 7 * 24 * 3600
const QUOTA_KEY = 'quota:until'

export interface CachedSegment {
  text: string
  nextByte: number
  hasMore: boolean
  truncated: boolean
  totalBytes: number
  at: number
}

/** 免费额度按 UTC 零点重置，对应北京时间 08:00 */
export function nextResetAt(now: number = Date.now()): number {
  const d = new Date(now)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

/** 把时间戳写成北京时间的「11-30 08:00」 */
export function beijingTime(ts: number): string {
  const d = new Date(ts + 8 * 3600_000)
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

/** 已标记的额度恢复时间；0 表示额度可用（或无法判断） */
export async function quotaResetAt(env: Env): Promise<number> {
  if (!env.CACHE) return 0
  try {
    const raw = await env.CACHE.get(QUOTA_KEY)
    const at = raw ? Number(raw) : 0
    return Number.isFinite(at) && at > Date.now() ? at : 0
  } catch {
    return 0
  }
}

/** 额度耗尽时打标，TTL 撑到重置点之后一分钟，过期自动消失 */
export async function markQuota(env: Env): Promise<number> {
  const until = nextResetAt()
  if (!env.CACHE) return until
  try {
    const ttl = Math.max(60, Math.ceil((until - Date.now()) / 1000) + 60)
    await env.CACHE.put(QUOTA_KEY, String(until), { expirationTtl: ttl })
  } catch {
    /* 打标失败不影响后续判断，只是没法提前短路 */
  }
  return until
}

/** 给用户看的额度提示：带恢复时间和剩余小时数 */
export function quotaMessage(until: number): string {
  if (!until) {
    return '今天的免费语音识别额度已用完（每天约 3.5 小时音频），明天会自动恢复，或先转更短的视频'
  }
  const hours = Math.max(1, Math.ceil((until - Date.now()) / 3600_000))
  return `今天的免费语音识别额度已用完（每天约 3.5 小时音频）。约 ${hours} 小时后恢复（${beijingTime(
    until
  )}），已转过的视频可以直接复用缓存文案`
}

/** 作品 ID 只允许字母数字与下划线，避免拼出奇怪的 KV key */
export function safeVideoId(raw: unknown): string {
  return typeof raw === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(raw) ? raw : ''
}

function segKey(videoId: string, fromByte: number): string {
  return `tx:${videoId}:${Math.max(0, Math.round(fromByte))}`
}

export async function getSegment(env: Env, videoId: string, fromByte: number): Promise<CachedSegment | null> {
  if (!env.CACHE || !videoId) return null
  try {
    const raw = await env.CACHE.get(segKey(videoId, fromByte))
    if (!raw) return null
    const parsed = JSON.parse(raw) as CachedSegment
    if (typeof parsed?.text !== 'string' || !parsed.text) return null
    return parsed
  } catch {
    return null
  }
}

export async function putSegment(
  env: Env,
  videoId: string,
  fromByte: number,
  value: CachedSegment
): Promise<void> {
  if (!env.CACHE || !videoId || !value.text) return
  try {
    await env.CACHE.put(segKey(videoId, fromByte), JSON.stringify(value), { expirationTtl: SEG_TTL })
  } catch {
    /* 缓存写失败不影响本次结果 */
  }
}
