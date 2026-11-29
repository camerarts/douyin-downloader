import type { Env } from './types'
import { isAllowedCdn, json, safeFilename } from './lib'

/** 单个完整文件的上限；带 Range 的请求只取一小段，不受此限制 */
const MAX_BYTES = 1024 * 1024 * 1024

/**
 * 媒体代理：把抖音 CDN 的资源透传给浏览器。
 *
 * 两个必须做对的地方（否则长视频播不动）：
 * 1. 透传 Range / If-Range 并原样返回 206。视频的 moov 元数据常在文件尾部，
 *    浏览器靠 Range 请求直接跳到尾部读元数据；若代理返回整包 200，
 *    浏览器既读不到时长也无法拖动，播放器会一直停在 0:00。
 * 2. 不给整条请求设总超时。一个十几分钟的视频有几百 MB，边下边播的时间
 *    远超 60 秒，写死 AbortSignal.timeout 会在中途把 body 掐断。
 */
export async function handleDownload(request: Request, _env: Env): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, 405)

  const u = new URL(request.url)
  const source = u.searchParams.get('source') ?? ''
  const filename = safeFilename(u.searchParams.get('filename') ?? 'douyin-media')
  const inline = u.searchParams.get('inline') === '1'

  if (!source) return json({ error: '缺少资源地址', error_kind: 'invalid_input' }, 400)

  let target: URL
  try {
    target = new URL(source)
  } catch {
    return json({ error: '资源地址无效', error_kind: 'invalid_input' }, 400)
  }

  if (!['https:', 'http:'].includes(target.protocol) || !isAllowedCdn(target.hostname)) {
    return json({ error: '不允许的资源域名', error_kind: 'forbidden_host' }, 400)
  }

  const range = request.headers.get('Range')
  const ifRange = request.headers.get('If-Range')

  const upstreamHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
    Referer: 'https://www.douyin.com/',
  }
  if (range) upstreamHeaders.Range = range
  if (ifRange) upstreamHeaders['If-Range'] = ifRange

  let upstream: Response
  try {
    upstream = await fetch(target.toString(), {
      headers: upstreamHeaders,
      redirect: 'follow',
    })
  } catch {
    return json({ error: '资源获取失败', error_kind: 'network' }, 502)
  }

  // 416 是合法的范围响应（浏览器试探性请求），原样带回 Content-Range 让它自己收敛
  if (upstream.status === 416) {
    const h = new Headers()
    const cr = upstream.headers.get('Content-Range')
    if (cr) h.set('Content-Range', cr)
    h.set('Accept-Ranges', 'bytes')
    h.set('Cache-Control', 'no-store')
    return new Response(null, { status: 416, headers: h })
  }

  if (!upstream.ok && upstream.status !== 206) {
    return json({ error: `资源返回 HTTP ${upstream.status}`, error_kind: 'upstream_error' }, 502)
  }

  const isPartial = upstream.status === 206
  const length = Number(upstream.headers.get('Content-Length') ?? 0)
  // 只对「整包」做体积拦截；分段响应里 Content-Length 只是这一段的长度
  if (!isPartial && !range && Number.isFinite(length) && length > MAX_BYTES) {
    return json({ error: '文件过大，无法代理', error_kind: 'too_large' }, 413)
  }

  const contentType = upstream.headers.get('Content-Type') ?? 'application/octet-stream'
  const isImage = contentType.startsWith('image/')
  const ext = contentType.includes('video') ? 'mp4' : isImage ? 'jpg' : contentType.includes('audio') ? 'mp3' : 'bin'
  const finalName = /\.(mp4|jpg|jpeg|png|webp|mp3|m4a|zip)$/i.test(filename) ? filename : `${filename}.${ext}`

  const headers = new Headers()
  headers.set('Content-Type', contentType)
  headers.set('Accept-Ranges', 'bytes')
  // inline=1 用于 <img> / <video> 内联展示：不加 attachment，否则浏览器会当作下载
  if (!inline) {
    headers.set('Content-Disposition', `attachment; filename="${safeFilename(finalName)}"; filename*=UTF-8''${encodeURIComponent(finalName)}`)
  }
  // 视频/音频不走边缘缓存：缓存整包会让后续 Range 请求拿到 200，播放器又回到读不到元数据的状态
  headers.set('Cache-Control', inline && isImage ? 'public, max-age=300' : 'no-store')

  const contentRange = upstream.headers.get('Content-Range')
  if (contentRange) headers.set('Content-Range', contentRange)
  if (Number.isFinite(length) && length > 0) headers.set('Content-Length', String(length))
  const etag = upstream.headers.get('ETag')
  if (etag) headers.set('ETag', etag)
  const lastModified = upstream.headers.get('Last-Modified')
  if (lastModified) headers.set('Last-Modified', lastModified)

  if (request.method === 'HEAD') {
    return new Response(null, { status: upstream.status, headers })
  }

  return new Response(upstream.body, { status: upstream.status, headers })
}
