import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegPathImport from 'ffmpeg-static'
import ffprobeStatic from '@ffprobe-installer/ffprobe'

// ─────────────────────────────────────────────────────────────────────────────
// Media Proxy
// ─────────────────────────────────────────────────────────────────────────────
// Prepare arbitrary media containers and codecs (MKV, AVI, WMV, HEVC, and so on)
// so the scene editor can play them.
//
// Order of work:
//   0) Probe container / video / audio codecs with ffprobe
//   1) If Chromium can play the file as-is, serve the original (skip the proxy)
//   2) remux (-c copy)
//   3) audio-only encode (-c:v copy -c:a aac)
//   4) full transcode (h264 + aac, 720p cap, hardware encoder first)

function asarToUnpacked(p: string | null | undefined): string | null {
  if (!p) return null
  return p.replace('app.asar', 'app.asar.unpacked')
}

const ffmpegPath = asarToUnpacked((ffmpegPathImport as unknown as string | null) ?? null)
const ffprobePath = asarToUnpacked(ffprobeStatic.path ?? null)

let cacheDir: string | null = null

export type ProxyProgress = {
  id: number
  mode: 'probe' | 'remux' | 'audio-encode' | 'transcode' | 'ready' | 'error'
  timeSec?: number
  durationSec?: number
  message?: string
}

type InFlight = {
  promise: Promise<string>
  cp: ChildProcessWithoutNullStreams | null
  cancel: () => void
}

const inFlight = new Map<number, InFlight>()
// File path the media:// handler actually serves (original or proxy)
const readyMap = new Map<number, string>()

// Detected hardware encoder (h264_nvenc / h264_qsv / h264_amf / libx264)
let preferredH264Encoder: string | null = null
let encoderDetectionPromise: Promise<string> | null = null

/** Set the cache directory (call again when settings change the path) */
export function configureMediaProxy(dir: string): void {
  cacheDir = dir
  try { fs.mkdirSync(cacheDir, { recursive: true }) } catch { /* ignore */ }
  // Start hardware-encoder detection in the background
  if (!encoderDetectionPromise) {
    encoderDetectionPromise = detectH264Encoder().then((enc) => {
      preferredH264Encoder = enc
      return enc
    })
  }
}

export function getProxyPath(id: number): string | null {
  return readyMap.get(id) ?? null
}

// ─────────────────────────────────────────────────────────────────────────────
// Detect a hardware encoder (short real encode test)
// ─────────────────────────────────────────────────────────────────────────────
async function testEncoder(encoder: string): Promise<boolean> {
  if (!ffmpegPath) return false
  return new Promise((resolve) => {
    const cp = spawn(
      ffmpegPath!,
      [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=64x64:r=10:d=0.2',
        '-c:v', encoder,
        '-f', 'null', '-',
      ],
      { windowsHide: true },
    )
    let failed = false
    cp.on('error', () => { failed = true; resolve(false) })
    cp.on('close', (code) => {
      if (failed) return
      resolve(code === 0)
    })
  })
}

async function detectH264Encoder(): Promise<string> {
  // Priority by platform
  const candidates = (() => {
    const plat = os.platform()
    if (plat === 'win32') return ['h264_nvenc', 'h264_qsv', 'h264_amf']
    if (plat === 'darwin') return ['h264_videotoolbox']
    return ['h264_nvenc', 'h264_vaapi', 'h264_qsv']
  })()
  for (const enc of candidates) {
    try {
      const ok = await testEncoder(enc)
      if (ok) return enc
    } catch { /* ignore */ }
  }
  return 'libx264'
}

export function getPreferredH264Encoder(): string {
  return preferredH264Encoder ?? 'libx264'
}

// ─────────────────────────────────────────────────────────────────────────────
// Probe container and codecs with ffprobe
// ─────────────────────────────────────────────────────────────────────────────
type ProbeResult = {
  durationSec: number | null
  formatName: string
  videoCodec: string | null
  videoHeight: number | null
  audioCodec: string | null
  audioChannels: number | null
  pixFmt: string | null
}

function probeFile(filePath: string): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    if (!ffprobePath) return reject(new Error('ffprobe binary not found'))
    const cp = spawn(
      ffprobePath,
      [
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { windowsHide: true },
    )
    let out = ''
    let err = ''
    cp.stdout.on('data', (b) => { out += b.toString('utf8') })
    cp.stderr.on('data', (b) => { err += b.toString('utf8') })
    cp.on('error', reject)
    cp.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`ffprobe exit ${code}: ${err.slice(-500)}`))
        return
      }
      try {
        const j = JSON.parse(out)
        const streams: any[] = Array.isArray(j.streams) ? j.streams : []
        const v = streams.find((s) => s.codec_type === 'video')
        const a = streams.find((s) => s.codec_type === 'audio')
        const fmt = j.format?.format_name ?? ''
        const durStr = j.format?.duration
        const dur = durStr ? parseFloat(durStr) : NaN
        resolve({
          durationSec: Number.isFinite(dur) ? dur : null,
          formatName: String(fmt),
          videoCodec: v?.codec_name ?? null,
          videoHeight: typeof v?.height === 'number' ? v.height : null,
          audioCodec: a?.codec_name ?? null,
          audioChannels: typeof a?.channels === 'number' ? a.channels : null,
          pixFmt: v?.pix_fmt ?? null,
        })
      } catch (e) {
        reject(e as Error)
      }
    })
  })
}

// Audio codecs Chromium decodes inside MP4 (AC3/DTS/PCM play silently with no error)
const MP4_AUDIO_CODECS = ['aac', 'mp3']

// Whether Chromium (Electron) can play the file natively
function isNativelyPlayable(ext: string, probe: ProbeResult): boolean {
  const e = ext.toLowerCase()
  const vc = (probe.videoCodec ?? '').toLowerCase()
  const ac = (probe.audioCodec ?? '').toLowerCase()
  const pf = (probe.pixFmt ?? '').toLowerCase()
  const fmt = probe.formatName.toLowerCase()

  // Only yuv420p pix_fmt is reliable (10-bit and 4:4:4 are problematic)
  if (pf && pf !== 'yuv420p') return false

  // MP4 / MOV / M4V family
  if (e === '.mp4' || e === '.m4v' || e === '.mov' || fmt.includes('mov,mp4,m4a')) {
    if (vc !== 'h264') return false
    if (ac && !MP4_AUDIO_CODECS.includes(ac)) return false
    return true
  }
  // WebM
  if (e === '.webm' || fmt.includes('webm')) {
    if (!['vp8', 'vp9', 'av1'].includes(vc)) return false
    if (ac && !['opus', 'vorbis'].includes(ac)) return false
    return true
  }
  // Other containers need a proxy
  return false
}

// ─────────────────────────────────────────────────────────────────────────────
// Cache helpers
// ─────────────────────────────────────────────────────────────────────────────
function cacheKey(id: number, srcStat: fs.Stats): string {
  const mtime = Math.floor(srcStat.mtimeMs)
  const size = srcStat.size
  return `${id}_${mtime}_${size}.mp4`
}

function cleanupOtherCachesFor(id: number, keepName: string): void {
  if (!cacheDir) return
  try {
    for (const entry of fs.readdirSync(cacheDir)) {
      if (entry.startsWith(`${id}_`) && entry !== keepName) {
        try { fs.unlinkSync(path.join(cacheDir, entry)) } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

// Pull time / duration out of one ffmpeg stderr line
function parseTimeSec(line: string): number | null {
  const m = line.match(/time=(\d+):(\d+):(\d+)(?:\.(\d+))?/)
  if (!m) return null
  const h = parseInt(m[1], 10)
  const mi = parseInt(m[2], 10)
  const s = parseInt(m[3], 10)
  const frac = m[4] ? parseInt(m[4].padEnd(3, '0').slice(0, 3), 10) / 1000 : 0
  return h * 3600 + mi * 60 + s + frac
}

function parseDurationSec(line: string): number | null {
  const m = line.match(/Duration:\s*(\d+):(\d+):(\d+)(?:\.(\d+))?/)
  if (!m) return null
  const h = parseInt(m[1], 10)
  const mi = parseInt(m[2], 10)
  const s = parseInt(m[3], 10)
  const frac = m[4] ? parseInt(m[4].padEnd(3, '0').slice(0, 3), 10) / 1000 : 0
  return h * 3600 + mi * 60 + s + frac
}

// ─────────────────────────────────────────────────────────────────────────────
// Tier definitions
// ─────────────────────────────────────────────────────────────────────────────
type TierMode = Exclude<ProxyProgress['mode'], 'ready' | 'error' | 'probe'>

type Tier = {
  mode: TierMode
  buildArgs: (input: string, output: string, probe: ProbeResult) => string[]
}

function buildTranscodeVideoArgs(probe: ProbeResult): string[] {
  const enc = getPreferredH264Encoder()
  const args: string[] = ['-c:v', enc]
  // 720p cap (no upscale)
  const h = probe.videoHeight ?? 0
  const needScale = h > 720
  if (needScale) {
    // -2 forces an even width
    args.push('-vf', 'scale=-2:720')
  }
  // Quality and speed options per encoder
  if (enc === 'h264_nvenc') {
    args.push('-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0')
  } else if (enc === 'h264_qsv') {
    args.push('-preset', 'veryfast', '-global_quality', '23')
  } else if (enc === 'h264_amf') {
    args.push('-quality', 'speed', '-rc', 'cqp', '-qp_i', '23', '-qp_p', '25')
  } else if (enc === 'h264_videotoolbox') {
    args.push('-q:v', '50')
  } else if (enc === 'h264_vaapi') {
    args.push('-qp', '23')
  } else {
    args.push('-preset', 'veryfast', '-crf', '23')
  }
  args.push('-pix_fmt', 'yuv420p')
  return args
}

const TIERS: Tier[] = [
  {
    mode: 'remux',
    buildArgs: (input, output) => [
      '-y',
      '-hide_banner',
      '-loglevel', 'info',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c', 'copy',
      '-movflags', '+faststart',
      '-f', 'mp4',
      output,
    ],
  },
  {
    mode: 'audio-encode',
    buildArgs: (input, output) => [
      '-y',
      '-hide_banner',
      '-loglevel', 'info',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '160k',
      '-movflags', '+faststart',
      '-f', 'mp4',
      output,
    ],
  },
  {
    mode: 'transcode',
    buildArgs: (input, output, probe) => [
      '-y',
      '-hide_banner',
      '-loglevel', 'info',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      ...buildTranscodeVideoArgs(probe),
      '-c:a', 'aac',
      '-b:a', '160k',
      '-movflags', '+faststart',
      '-f', 'mp4',
      output,
    ],
  },
]

function runTier(
  tier: Tier,
  input: string,
  output: string,
  probe: ProbeResult,
  onProgress: (p: ProxyProgress) => void,
  id: number,
  setCp: (cp: ChildProcessWithoutNullStreams) => void,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    if (!ffmpegPath) {
      resolve({ ok: false, stderr: 'ffmpeg binary not found' })
      return
    }
    let duration: number | null = probe.durationSec ?? null
    let stderrTail = ''
    const cp = spawn(ffmpegPath, tier.buildArgs(input, output, probe), { windowsHide: true })
    setCp(cp)

    cp.stderr.on('data', (buf: Buffer) => {
      const text = buf.toString('utf8')
      stderrTail = (stderrTail + text).slice(-2000)
      for (const line of text.split(/\r?\n/)) {
        if (duration == null) {
          const d = parseDurationSec(line)
          if (d != null) duration = d
        }
        const t = parseTimeSec(line)
        if (t != null) {
          onProgress({
            id,
            mode: tier.mode,
            timeSec: t,
            durationSec: duration ?? undefined,
          })
        }
      }
    })

    cp.on('error', (err) => {
      resolve({ ok: false, stderr: stderrTail + '\n' + String(err) })
    })

    cp.on('close', (code) => {
      if (code === 0) resolve({ ok: true, stderr: stderrTail })
      else resolve({ ok: false, stderr: stderrTail })
    })
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// prepareProxy
// ─────────────────────────────────────────────────────────────────────────────

export function prepareProxy(
  id: number,
  filePath: string,
  onProgress: (p: ProxyProgress) => void,
  options?: { direct?: boolean },
): Promise<string> {
  const existing = inFlight.get(id)
  if (existing) return existing.promise

  // Play-only: serve the original with no probe or transcode (the renderer retries the normal path if playback fails)
  if (options?.direct) {
    readyMap.set(id, filePath)
    return Promise.resolve(filePath)
  }

  const promise = (async () => {
    if (!ffmpegPath) throw new Error('ffmpeg binary not found')
    if (!ffprobePath) throw new Error('ffprobe binary not found')
    if (!cacheDir) throw new Error('mediaProxy not configured')

    const stat = await fs.promises.stat(filePath)
    const ext = path.extname(filePath)

    // 0) probe
    onProgress({ id, mode: 'probe' })
    let probe: ProbeResult
    try {
      probe = await probeFile(filePath)
    } catch (err) {
      // If the probe fails, fall back to empty info (try every tier)
      probe = {
        durationSec: null,
        formatName: '',
        videoCodec: null,
        videoHeight: null,
        audioCodec: null,
        audioChannels: null,
        pixFmt: null,
      }
      onProgress({ id, mode: 'probe', message: `probe failed: ${String(err)}` })
    }

    // A) Skip the proxy when the original plays as-is
    if (isNativelyPlayable(ext, probe)) {
      readyMap.set(id, filePath)
      onProgress({
        id,
        mode: 'ready',
        durationSec: probe.durationSec ?? undefined,
        message: 'native',
      })
      return filePath
    }

    const name = cacheKey(id, stat)
    const outPath = path.join(cacheDir, name)
    const srcAudio = (probe.audioCodec ?? '').toLowerCase()
    const audioCompat = !srcAudio || MP4_AUDIO_CODECS.includes(srcAudio)

    // Cache hit (drop an older remux cache that copied audio and went silent, then rebuild it)
    try {
      const s = await fs.promises.stat(outPath)
      const cachedAudio = s.size > 0 && !audioCompat
        ? ((await probeFile(outPath).catch(() => null))?.audioCodec ?? '').toLowerCase()
        : ''
      if (s.size > 0 && (!cachedAudio || MP4_AUDIO_CODECS.includes(cachedAudio))) {
        readyMap.set(id, outPath)
        onProgress({
          id,
          mode: 'ready',
          durationSec: probe.durationSec ?? undefined,
          message: 'cache',
        })
        return outPath
      }
    } catch { /* missing → create it */ }

    cleanupOtherCachesFor(id, name)

    // Wait for hardware-encoder detection (resolves immediately if it already finished)
    if (encoderDetectionPromise) {
      try { await encoderDetectionPromise } catch { /* ignore */ }
    }

    let lastStderr = ''

    const setCp = (cp: ChildProcessWithoutNullStreams) => {
      const entry = inFlight.get(id)
      if (entry) entry.cp = cp
    }

    // If the video codec is not h264, remux and audio-encode tiers are useless — go straight to transcode
    // If the audio codec is not in MP4_AUDIO_CODECS, remux (-c copy) would be silent, so start at audio-encode
    const vc = (probe.videoCodec ?? '').toLowerCase()
    const videoCompat = vc === 'h264' && (!probe.pixFmt || probe.pixFmt.toLowerCase() === 'yuv420p')
    const tiersToRun: Tier[] = !videoCompat
      ? TIERS.filter((t) => t.mode === 'transcode')
      : audioCompat
        ? TIERS
        : TIERS.filter((t) => t.mode !== 'remux')

    for (const tier of tiersToRun) {
      onProgress({ id, mode: tier.mode, durationSec: probe.durationSec ?? undefined })
      const r = await runTier(tier, filePath, outPath, probe, onProgress, id, setCp)
      if (r.ok) {
        readyMap.set(id, outPath)
        onProgress({
          id,
          mode: 'ready',
          durationSec: probe.durationSec ?? undefined,
        })
        return outPath
      }
      lastStderr = r.stderr
      try { await fs.promises.unlink(outPath) } catch { /* ignore */ }
    }

    onProgress({ id, mode: 'error', message: 'All ffmpeg tiers failed' })
    throw new Error(`ffmpeg failed: ${lastStderr.split('\n').slice(-5).join(' | ')}`)
  })()

  const entry: InFlight = {
    promise,
    cp: null,
    cancel: () => {
      const e = inFlight.get(id)
      if (e?.cp && !e.cp.killed) {
        try { e.cp.kill() } catch { /* ignore */ }
      }
    },
  }
  inFlight.set(id, entry)

  // The caller receives the failure, so ignore rejection of this cleanup promise (cancelled transcode when the window closes)
  promise.finally(() => {
    inFlight.delete(id)
  }).catch(() => {})

  return promise
}

export function cancelProxy(id: number): void {
  const entry = inFlight.get(id)
  if (!entry) return
  try { entry.cancel() } catch { /* ignore */ }
}

/** Drop this item's transcode cache when the file is deleted */
export function deleteProxyCache(id: number): void {
  cancelProxy(id)
  readyMap.delete(id)
  cleanupOtherCachesFor(id, '')
}

export function isFfmpegAvailable(): boolean {
  return !!ffmpegPath && fs.existsSync(ffmpegPath)
}
