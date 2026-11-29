import type { Env } from './types'
import { json } from './lib'

const TURNSTILE_VERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

async function verifyTurnstile(token: string, secret: string, ip: string): Promise<boolean> {
  try {
    const res = await fetch(TURNSTILE_VERIFY, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(10_000),
    })
    const data = (await res.json()) as { success?: boolean }
    return data.success === true
  } catch {
    return false
  }
}

/**
 * 统一的人机验证闸门：返回 null 表示放行，否则返回应直接下发的错误响应。
 * 所有对外解析类接口都必须先过这一关，避免出现绕过 Turnstile 的旁路。
 */
export async function requireVerified(request: Request, env: Env): Promise<Response | null> {
  const secret = env.TURNSTILE_SECRET_KEY
  if (secret) {
    const token = request.headers.get('X-Turnstile-Token') ?? ''
    const ip = request.headers.get('CF-Connecting-IP') ?? ''
    if (!token || !(await verifyTurnstile(token, secret, ip))) {
      return json({ error: '安全验证未通过，请刷新后重试', error_kind: 'verification_failed' }, 403)
    }
    return null
  }
  if (env.ALLOW_UNVERIFIED !== 'true') {
    return json({ error: '服务尚未配置安全验证密钥', error_kind: 'server_misconfigured' }, 503)
  }
  return null
}
