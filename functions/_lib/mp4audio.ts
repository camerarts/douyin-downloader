/**
 * 从 MP4 里抽出 AAC 音轨并封装成 ADTS 流。
 *
 * 为什么需要：Workers AI 的 Whisper 单次输入上限约 25MB，而抖音视频轨占了 90% 的体积，
 * 一个 137 秒的 720p 视频就有 21MB，音频轨只有 2.2MB。抽出音轨后同样的上限能覆盖 20 分钟以上。
 *
 * 实现要点：
 * 1. 用 Range 请求探测文件头，找到 moov（faststart 或尾部存储都支持）；
 * 2. 解析 moov → trak(handler=soun) → stbl 的四张表，得到每个音频 sample 的文件偏移与长度；
 * 3. 按块 Range 读取（抖音的 mdat 音视频交错，只能按块取再挑出音频字节）；
 * 4. 给每个 AAC 原始帧加 7 字节 ADTS 头，拼成 Whisper 可直接识别的 .aac 流。
 *
 * 任何一步不符合预期都返回 null，由调用方回退到「整文件直送」的老路径。
 */

const HEAD_PROBE = 256 * 1024
const TAIL_PROBE = 512 * 1024
const BLOCK = 6 * 1024 * 1024
/** moov 自身通常远小于这个值，超过说明表异常，直接放弃 */
const MAX_MOOV = 12 * 1024 * 1024
/** 单块上限：块越大子请求越少，但单次内存与超时风险上升 */
const MAX_BLOCK = 32 * 1024 * 1024
/** 目标分块数：免费版单次调用只有 50 个子请求，还要留给识别与补标点 */
const TARGET_BLOCKS = 22
/** 抽轨阶段最多消耗的子请求数，超出就带着已抽到的音频收工 */
const REQUEST_BUDGET = 34
const MAX_BLOCKS = 28

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0
const u16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1]
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 0x100000000 + u32(b, o + 4)
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n))

interface Node {
  type: string
  body: number
  end: number
}

/** 列出 [from, to) 区间内的同级 box；遇到不完整的 box 立即停止 */
function boxes(buf: Uint8Array, from: number, to: number): Node[] {
  const out: Node[] = []
  let p = from
  while (p + 8 <= to) {
    let size = u32(buf, p)
    const type = ascii(buf, p + 4, 4)
    let head = 8
    if (size === 1) {
      if (p + 16 > to) break
      size = u64(buf, p + 8)
      head = 16
    } else if (size === 0) {
      size = to - p
    }
    if (size < head || p + size > to) break
    out.push({ type, body: p + head, end: p + size })
    p += size
  }
  return out
}

const pick = (list: Node[], type: string) => list.find((n) => n.type === type)
function child(buf: Uint8Array, node: Node | undefined, type: string): Node | undefined {
  if (!node) return undefined
  return pick(boxes(buf, node.body, node.end), type)
}

interface TrackPlan {
  samples: { offset: number; size: number }[]
  asc: Uint8Array
  durationMs: number
}

/** 在 descriptor 序列里递归找 tag 0x05（AudioSpecificConfig） */
function scanDescriptors(buf: Uint8Array, from: number, to: number, depth = 0): Uint8Array | null {
  if (depth > 4) return null
  let p = from
  while (p + 2 <= to) {
    const tag = buf[p]
    let len = 0
    let i = p + 1
    for (let n = 0; n < 4 && i < to; n++) {
      const byte = buf[i++]
      len = (len << 7) | (byte & 0x7f)
      if (!(byte & 0x80)) break
    }
    if (i + len > to) return null
    if (tag === 0x05) return len >= 2 ? buf.subarray(i, i + len) : null
    // ES_Descriptor：ES_ID(2) + flags(1) 之后是子描述符
    if (tag === 0x03) {
      const inner = scanDescriptors(buf, i + 3, i + len, depth + 1)
      if (inner) return inner
    }
    // DecoderConfigDescriptor：objectType(1) + streamType(1) + bufferSize(3) + 两个码率(4+4)
    if (tag === 0x04) {
      const inner = scanDescriptors(buf, i + 13, i + len, depth + 1)
      if (inner) return inner
    }
    p = i + len
  }
  return null
}

/** 从 stsd 里取出第一个 AAC 音频条目的 AudioSpecificConfig */
function findAsc(buf: Uint8Array, stsdBody: number, stsdEnd: number): Uint8Array | null {
  // stsd: version/flags(4) + entry_count(4)，之后是 sample entry 列表
  let p = stsdBody + 8
  while (p + 36 <= stsdEnd) {
    const entrySize = u32(buf, p)
    const format = ascii(buf, p + 4, 4)
    if (entrySize < 36 || p + entrySize > stsdEnd) return null
    if (format === 'mp4a' || format === 'enca') {
      // AudioSampleEntry 固定 28 字节，之后才是 esds 等子 box
      const esds = boxes(buf, p + 36, p + entrySize).find((n) => n.type === 'esds')
      if (!esds) return null
      return scanDescriptors(buf, esds.body + 4, esds.end)
    }
    p += entrySize
  }
  return null
}

/** 解析 moov，返回音频 sample 表；buf 的绝对文件偏移是 base */
function parseMoov(buf: Uint8Array): TrackPlan | null {
  const moov = pick(boxes(buf, 0, buf.length), 'moov')
  if (!moov) return null

  for (const trak of boxes(buf, moov.body, moov.end).filter((n) => n.type === 'trak')) {
    const mdia = child(buf, trak, 'mdia')
    const hdlr = child(buf, mdia, 'hdlr')
    if (!hdlr) continue
    // hdlr: version/flags(4) + pre_defined(4) + handler_type(4)
    if (ascii(buf, hdlr.body + 8, 4) !== 'soun') continue

    const stbl = child(buf, child(buf, mdia, 'minf'), 'stbl')
    if (!stbl) continue
    const stsd = child(buf, stbl, 'stsd')
    const stsz = child(buf, stbl, 'stsz')
    const stsc = child(buf, stbl, 'stsc')
    const stco = child(buf, stbl, 'stco')
    const co64 = child(buf, stbl, 'co64')
    const stts = child(buf, stbl, 'stts')
    if (!stsd || !stsz || !stsc || (!stco && !co64)) continue

    const asc = findAsc(buf, stsd.body, stsd.end)
    if (!asc) continue

    // stsz：固定长度或逐条长度表
    const fixed = u32(buf, stsz.body + 4)
    const count = u32(buf, stsz.body + 8)
    if (!count) continue
    const sizes: number[] = []
    for (let i = 0; i < count; i++) {
      sizes.push(fixed || u32(buf, stsz.body + 12 + i * 4))
    }

    // stsc：sample 与 chunk 的映射
    const stscCount = u32(buf, stsc.body + 4)
    const stscEntries: { first: number; per: number }[] = []
    for (let i = 0; i < stscCount; i++) {
      const o = stsc.body + 8 + i * 12
      stscEntries.push({ first: u32(buf, o), per: u32(buf, o + 4) })
    }

    // stco / co64：每个 chunk 的绝对文件偏移
    const chunkCount = u32(buf, (stco ?? co64)!.body + 4)
    const chunkOffset = (i: number) =>
      stco ? u32(buf, stco.body + 8 + i * 4) : u64(buf, co64!.body + 8 + i * 8)

    const samples: { offset: number; size: number }[] = []
    let si = 0
    // stsc 的条目数与 chunk 数是同级的（长视频都是几万条），
    // 每个 chunk 都从头扫一遍映射表会退化成平方级（实测 20 亿次迭代、2 秒 CPU），
    // 用游标单调推进即可降到 O(chunks + entries)。
    let sc = 0
    for (let c = 0; c < chunkCount && si < count; c++) {
      while (sc + 1 < stscEntries.length && stscEntries[sc + 1].first <= c + 1) sc++
      const per = stscEntries[sc]?.per ?? 0
      let off = chunkOffset(c)
      for (let k = 0; k < per && si < count; k++) {
        const size = sizes[si]
        if (size > 0) samples.push({ offset: off, size })
        off += size
        si++
      }
    }
    if (!samples.length) continue

    // stts：用总样本数 × 时间刻度估时长，用于判断是否被截断
    let durationMs = 0
    if (stts) {
      const n = u32(buf, stts.body + 4)
      let ticks = 0
      for (let i = 0; i < n; i++) {
        const o = stts.body + 8 + i * 8
        ticks += u32(buf, o) * u32(buf, o + 4)
      }
      const mdhd = child(buf, mdia, 'mdhd')
      if (mdhd) {
        const version = buf[mdhd.body]
        const scale = version === 1 ? u32(buf, mdhd.body + 20) : u32(buf, mdhd.body + 12)
        if (scale > 0) durationMs = Math.round((ticks / scale) * 1000)
      }
    }

    return { samples, asc, durationMs }
  }
  return null
}

interface RangeResult {
  bytes: Uint8Array
  total: number
}

async function fetchRange(
  url: string,
  start: number,
  end: number,
  headers: Record<string, string>
): Promise<RangeResult | null> {
  try {
    const res = await fetch(url, {
      headers: { ...headers, Range: `bytes=${start}-${end}` },
      signal: AbortSignal.timeout(60_000),
    })
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const cr = res.headers.get('Content-Range') ?? ''
    const total = Number(cr.split('/')[1] ?? 0)
    const bytes = new Uint8Array(await res.arrayBuffer())
    return { bytes, total: Number.isFinite(total) ? total : 0 }
  } catch {
    return null
  }
}

/**
 * 分块读取的重试包装。抖音 CDN 在连续多次 Range 请求后偶发超时或返回非 206，
 * 单次失败就放弃会让几十分钟的抽取工作前功尽弃。
 */
async function fetchRangeRetry(
  url: string,
  start: number,
  end: number,
  headers: Record<string, string>,
  tries = 2,
  counter?: { n: number }
): Promise<RangeResult | null> {
  for (let i = 0; i < tries; i++) {
    if (counter) counter.n++
    const got = await fetchRange(url, start, end, headers)
    if (got) return got
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 600 * (i + 1)))
  }
  return null
}

export interface ExtractedAudio {
  data: Uint8Array
  durationMs: number
  truncated: boolean
  /** 本段音频覆盖到文件哪个字节；下一段从这里继续 */
  nextByte: number
  totalBytes: number
  hasMore: boolean
}

/**
 * 抽出音轨。返回 null 表示这个文件不适合抽轨（不含 AAC、moov 找不到、Range 不支持等），
 * 调用方应回退到整文件直送。
 */
export async function extractAudioTrack(
  url: string,
  opts: {
    headers: Record<string, string>
    maxFileBytes: number
    maxAudioBytes: number
    /** 分段模式：从文件这个字节偏移开始取音频 */
    fromByte?: number
    /** 是否分段模式。注意第一段的 fromByte 就是 0，不能用它来判断 */
    segmented?: boolean
    /** 每读完一个数据块回调一次，用于给前端推进度 */
    onProgress?: (p: { pct: number; bytes: number }) => void
  }
): Promise<ExtractedAudio | null> {
  const req = { n: 0 }
  const head = await fetchRangeRetry(url, 0, HEAD_PROBE - 1, opts.headers, 3, req)
  if (!head || !head.total) return null
  const total = head.total
  if (total > opts.maxFileBytes) return null

  // 定位 moov：优先在头部（faststart），否则到文件尾找
  let moovBuf: Uint8Array | null = null

  // 头部窗口里可能有一个跨界的 box：长视频的 moov（含 seek 表）常有几 MB，
  // 超过 HEAD_PROBE 后 boxes() 会直接丢弃它，这里单独把它识别出来再补拉。
  let pendingMoov: { start: number; size: number } | null = null
  {
    let p = 0
    while (p + 8 <= head.bytes.length) {
      let size = u32(head.bytes, p)
      const type = ascii(head.bytes, p + 4, 4)
      let headLen = 8
      if (size === 1) {
        if (p + 16 > head.bytes.length) break
        size = u64(head.bytes, p + 8)
        headLen = 16
      } else if (size === 0) {
        size = total - p
      }
      if (size < headLen) break
      if (p + size > head.bytes.length) {
        if (type === 'moov' && size <= MAX_MOOV) pendingMoov = { start: p, size }
        break
      }
      p += size
    }
  }

  const top = boxes(head.bytes, 0, head.bytes.length)
  const headMoov = pick(top, 'moov')
  if (headMoov) {
    moovBuf = head.bytes.subarray(0, headMoov.end)
  } else if (pendingMoov) {
    const absEnd = Math.min(total, pendingMoov.start + pendingMoov.size)
    const rest = await fetchRangeRetry(url, head.bytes.length, absEnd - 1, opts.headers, 2, req)
    if (rest && head.bytes.length + rest.bytes.length >= absEnd) {
      const merged = new Uint8Array(absEnd - pendingMoov.start)
      merged.set(head.bytes.subarray(pendingMoov.start), 0)
      merged.set(rest.bytes.subarray(0, absEnd - head.bytes.length), head.bytes.length - pendingMoov.start)
      moovBuf = merged
    }
  }

  if (!moovBuf) {
    const tailStart = Math.max(0, total - TAIL_PROBE)
    const tail = await fetchRange(url, tailStart, total - 1, opts.headers)
    if (tail) {
      // 在尾部窗口里反查 moov 的 4 字节类型标记
      for (let i = tail.bytes.length - 8; i >= 4; i--) {
        if (ascii(tail.bytes, i, 4) !== 'moov') continue
        const boxStart = i - 4
        const size = u32(tail.bytes, boxStart)
        if (size < 8 || size > MAX_MOOV) continue
        const absStart = tailStart + boxStart
        if (absStart + size > total) continue
        if (absStart >= tailStart) {
          const offsetInTail = absStart - tailStart
          if (offsetInTail + size <= tail.bytes.length) {
            moovBuf = tail.bytes.subarray(offsetInTail, offsetInTail + size)
          } else {
            const got = await fetchRange(url, absStart, absStart + size - 1, opts.headers)
            if (!got || got.bytes.length < size) continue
            moovBuf = got.bytes
          }
          break
        }
      }
    }
  }
  if (!moovBuf) return null

  const plan = parseMoov(moovBuf)
  if (!plan || !plan.samples.length) return null

  const samples = [...plan.samples].sort((a, b) => a.offset - b.offset)

  // 分段模式（带 fromByte）：只处理该偏移之后的样本。单次调用扫过的字节数可控，
  // 长视频靠前端多轮调用拼出全文，绕开单次 2 秒 CPU 上限。
  const segStart = Math.max(0, Math.min(opts.fromByte ?? 0, total - 1))
  const segmented = opts.segmented === true

  // 全量模式：块大小随文件自适应，块数超上限就放大块而不是只读前半截
  const blockSize = segmented
    ? BLOCK * 2
    : Math.min(MAX_BLOCK, Math.max(BLOCK, Math.ceil(total / TARGET_BLOCKS)))

  let si = 0
  while (si < samples.length && samples[si].offset + samples[si].size <= segStart) si++
  if (si >= samples.length) return null

  // 预先把本段要读的块算出来：既能给前端报真实的分块进度，也便于统一控制请求数
  const blockStarts: number[] = []
  for (let i = si; i < samples.length && blockStarts.length <= MAX_BLOCKS + 1; i++) {
    const b = Math.floor(samples[i].offset / blockSize) * blockSize
    if (blockStarts[blockStarts.length - 1] !== b) blockStarts.push(b)
  }
  const totalBlocks = Math.min(blockStarts.length, MAX_BLOCKS)
  if (!totalBlocks) return null

  // 预分配输出缓冲，逐帧直接写入 ADTS 流。
  // 之前每帧都 new 一个 7 字节头 + slice 一份净荷，几十万个小对象光 GC 就能吃掉 1 秒 CPU。
  const aot = (plan.asc[0] >> 3) & 0x1f
  const sfIdx = ((plan.asc[0] & 0x07) << 1) | ((plan.asc[1] >> 7) & 0x01)
  const chan = (plan.asc[1] >> 3) & 0x0f
  const profile = Math.max(1, Math.min(4, (aot || 2) - 1))
  const cap = opts.maxAudioBytes + 7 * Math.min(samples.length, 400_000) + 64
  const out = new Uint8Array(cap)
  let written = 0
  let produced = 0
  // truncated 只表示「结果不完整」；是否已凑够音频另用一个标志，混用会让循环读完第一块就退出
  // 分段模式下「取满一段」是正常收工，不能算不完整，否则前端会误报截断
  let truncated = !segmented && blockStarts.length > MAX_BLOCKS
  let hitCap = false
  let nextByte = samples[si]?.offset ?? total

  for (let bi = 0; bi < totalBlocks; bi++) {
    const blockStart = blockStarts[bi]
    const blockEnd = Math.min(total - 1, blockStart + blockSize - 1)
    const inBlock: { offset: number; size: number }[] = []
    while (si < samples.length && samples[si].offset <= blockEnd) {
      inBlock.push(samples[si++])
    }

    // 子请求是硬上限（免费版 50 次/调用），预算见底就收工，别把后面的识别请求也挤掉
    if (req.n >= REQUEST_BUDGET) {
      if (!segmented) truncated = true
      break
    }
    const got = await fetchRangeRetry(url, blockStart, blockEnd, opts.headers, 2, req)
    if (!got) {
      // 单块重试仍失败时跳过它继续往后取：带缺口的不完整文案，远好过整次失败
      truncated = true
      opts.onProgress?.({ pct: Math.round(((bi + 1) / totalBlocks) * 100), bytes: produced })
      continue
    }
    for (const s of inBlock) {
      const rel = s.offset - blockStart
      if (rel < 0 || rel + s.size > got.bytes.length) continue
      const len = s.size + 7
      if (written + len > cap) {
        truncated = true
        hitCap = true
        break
      }
      // 直接写 7 字节 ADTS 头，不再为每帧分配对象
      out[written] = 0xff
      out[written + 1] = 0xf1
      out[written + 2] = (profile << 6) | (sfIdx << 2) | ((chan >> 2) & 0x01)
      out[written + 3] = ((chan & 0x03) << 6) | ((len >> 11) & 0x03)
      out[written + 4] = (len >> 3) & 0xff
      out[written + 5] = ((len & 0x07) << 5) | 0x1f
      out[written + 6] = 0xfc
      out.set(got.bytes.subarray(rel, rel + s.size), written + 7)
      written += len
      produced = written
      nextByte = s.offset + s.size
      if (produced >= opts.maxAudioBytes) {
        if (!segmented) truncated = true
        hitCap = true
        break
      }
    }
    opts.onProgress?.({ pct: Math.round(((bi + 1) / totalBlocks) * 100), bytes: produced })
    if (hitCap) break
  }

  // 全量模式下样本没取完就是截断；分段模式本来就只取一段，由 hasMore 表达
  if (!segmented && si < samples.length) truncated = true
  // 样本全部消费完且没被容量截断，说明这一段已经读到文件末尾
  if (si >= samples.length && !hitCap) nextByte = total

  if (!written) return null

  return {
    data: out.subarray(0, written),
    durationMs: plan.durationMs,
    truncated,
    nextByte,
    totalBytes: total,
    hasMore: nextByte < total - 1024,
  }
}
