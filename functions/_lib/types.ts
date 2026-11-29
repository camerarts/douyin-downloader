export interface AiBinding {
  run: (model: string, input: unknown) => Promise<unknown>
}

export interface Env {
  // Cloudflare Turnstile：secret 服务端校验，site key 公开给前端
  TURNSTILE_SECRET_KEY?: string
  TURNSTILE_SITE_KEY?: string
  // 未配置 Turnstile 时是否放行（仅本地开发设 true）
  ALLOW_UNVERIFIED?: string
  PARSER_PROVIDER?: string
  // Workers AI：语音转文案用
  AI?: AiBinding
  // KV：转写结果缓存 + 免费额度打标
  CACHE?: KVNamespace
}

export interface NormalizedMedia {
  type: 'video' | 'images'
  title: string
  author: string
  description: string
  cover: string
  videoUrl: string
  /** 最低码率视频源，转写超出单次上限时降级使用 */
  videoUrlAlt: string
  audioUrl: string
  /** music 音轨是否为作品原声（含人声），false 表示只是曲库 BGM */
  audioIsOriginal: boolean
  images: string[]
  motionPhotos: { index: number; imageUrl: string; videoUrl: string }[]
  /** 毫秒 */
  duration: number
  /** 抖音作品 ID，用于缓存转写结果（同一作品不重复消耗识别额度） */
  videoId: string
  watermarkStatus: 'removed' | 'unknown'
}

export interface ParseSuccess {
  provider: string
  resolvedUrl: string
  data: NormalizedMedia
}
