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
}

export interface NormalizedMedia {
  type: 'video' | 'images'
  title: string
  author: string
  description: string
  cover: string
  videoUrl: string
  videoUrlAlt: string
  audioUrl: string
  images: string[]
  motionPhotos: { index: number; imageUrl: string; videoUrl: string }[]
  watermarkStatus: 'removed' | 'unknown'
}

export interface ParseSuccess {
  provider: string
  resolvedUrl: string
  data: NormalizedMedia
}
