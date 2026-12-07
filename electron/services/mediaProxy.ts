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
  mode: 'probe' | 'queued' | 'remux' | 'audio-encode' | 'transcode' | 'ready' | 'error'
  timeSec?: number
  durationSec?: number
  /** queued only: jobs that run before this one */
  ahead?: number
  message?: string
}

/** Codecs a LAN player (Quest) reports it can decode, as ffprobe codec names. Without it the desktop Chromium rules apply. */
export type PlaybackCaps = { video: string[]; audio: string[]; tenBit: boolean }

export type ProxyQueueItem = {
  key: string
  id: number
  lan: boolean
  filePath: string
  fileName: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  mode: TierMode
  timeSec?: number
  durationSec?: number
  error?: string
}

/** Swaps the source file for the finished encode and returns the path that replaced it. */
export type OriginalReplacer = (id: number, srcPath: string, encodedPath: string, durationSec: number) => Promise<string>

type QueueJob = ProxyQueueItem & {
  outPath: string
  probe: ProbeResult
  tiers: Tier[]
  // Captured when the job is planned, so turning the setting off mid-encode still finishes the swap
  replacer: OriginalReplacer | null
  cp: ChildProcessWithoutNullStreams | null
  // Bumped on every run so a cancelled run that is still winding down cannot touch a retried one
  run: number
  listeners: Set<(p: ProxyProgress) => void>
  waiters: { resolve: (outPath: string) => void; reject: (err: Error) => void }[]
}

// Run order is array order; ffmpeg runs one job at a time (parallel jobs only fight over the hardware encoder)
const jobs: QueueJob[] = []
const planning = new Map<string, Promise<Plan>>()
let queueListener: (() => void) | null = null
// File path the media:// handler actually serves (original or proxy).
// LAN players use their own key so preparing on the Quest never swaps the file under an open desktop editor.
const readyMap = new Map<string, string>()

function readyKey(id: number, lan: boolean): string {
  return lan ? `${id}:lan` : String(id)
}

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

export function getProxyPath(id: number, lan = false): string | null {
  return readyMap.get(readyKey(id, lan)) ?? null
}

// LAN player encodes go next to the source instead of the cache when set. The .part extension keeps the
// library scanner and folder watcher from treating the unfinished file as a new video.
const ENCODING_SUFFIX = '.penijoy-encoding.mp4.part'
let originalReplacer: OriginalReplacer | null = null

export function setOriginalReplacer(fn: OriginalReplacer | null): void {
  originalReplacer = fn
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

// Whether Chromium (Electron, or the LAN player's browser when caps is given) can play the file natively
function isNativelyPlayable(ext: string, probe: ProbeResult, caps?: PlaybackCaps): boolean {
  const e = ext.toLowerCase()
  const vc = (probe.videoCodec ?? '').toLowerCase()
  const ac = (probe.audioCodec ?? '').toLowerCase()
  const pf = (probe.pixFmt ?? '').toLowerCase()
  const fmt = probe.formatName.toLowerCase()

  if (caps) {
    if (pf && pf !== 'yuv420p' && !(caps.tenBit && pf === 'yuv420p10le')) return false
    if (!caps.video.includes(vc) || (ac && !caps.audio.includes(ac))) return false
    // Matroska also reports "webm" as a format name, so only trust the extension for WebM
    return e === '.mp4' || e === '.m4v' || e === '.mov' || e === '.webm' || fmt.includes('mov,mp4,m4a')
  }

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
/** Cache file name without the extension. A LAN-only proxy appends `_lan`. */
function cacheKey(id: number, srcStat: fs.Stats): string {
  const mtime = Math.floor(srcStat.mtimeMs)
  const size = srcStat.size
  return `${id}_${mtime}_${size}`
}

function cleanupOtherCachesFor(id: number, keepNames: string[]): void {
  if (!cacheDir) return
  try {
    for (const entry of fs.readdirSync(cacheDir)) {
      if (entry.startsWith(`${id}_`) && !keepNames.includes(entry)) {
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
  buildArgs: (input: string, output: string, probe: ProbeResult, keepResolution: boolean) => string[]
}

function buildTranscodeVideoArgs(probe: ProbeResult, keepResolution: boolean): string[] {
  const enc = getPreferredH264Encoder()
  const args: string[] = ['-c:v', enc]
  // 720p cap (no upscale). A file that replaces the original keeps its resolution.
  const h = probe.videoHeight ?? 0
  const needScale = !keepResolution && h > 720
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
    buildArgs: (input, output, probe) => [
      '-y',
      '-hide_banner',
      '-loglevel', 'info',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c', 'copy',
      ...(probe.videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
      '-movflags', '+faststart',
      '-f', 'mp4',
      output,
    ],
  },
  {
    mode: 'audio-encode',
    buildArgs: (input, output, probe) => [
      '-y',
      '-hide_banner',
      '-loglevel', 'info',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      ...(probe.videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
      '-c:a', 'aac',
      '-b:a', '160k',
      '-movflags', '+faststart',
      '-f', 'mp4',
      output,
    ],
  },
  {
    mode: 'transcode',
    buildArgs: (input, output, probe, keepResolution) => [
      '-y',
      '-hide_banner',
      '-loglevel', 'info',
      '-i', input,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      ...buildTranscodeVideoArgs(probe, keepResolution),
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
  keepResolution: boolean,
): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    if (!ffmpegPath) {
      resolve({ ok: false, stderr: 'ffmpeg binary not found' })
      return
    }
    let duration: number | null = probe.durationSec ?? null
    let stderrTail = ''
    const cp = spawn(ffmpegPath, tier.buildArgs(input, output, probe, keepResolution), { windowsHide: true })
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
// Plan: probe, then the original or a cache hit is ready now; otherwise the ffmpeg tiers to queue
// ─────────────────────────────────────────────────────────────────────────────
type Plan = { ready: string } | { outPath: string; probe: ProbeResult; tiers: Tier[]; replacer: OriginalReplacer | null }

/** An encode next to the source counts as finished only when it is as long as the source (within 2s). */
async function isFinishedEncode(encodedPath: string, probe: ProbeResult): Promise<boolean> {
  const dur = (await probeFile(encodedPath).catch(() => null))?.durationSec ?? 0
  if (dur <= 0) return false
  return probe.durationSec == null || Math.abs(dur - probe.durationSec) <= 2
}

/** Swap the source for the encode. On any failure the encode stays next to the source and is served as is. */
async function replaceOriginal(
  replacer: OriginalReplacer,
  id: number,
  srcPath: string,
  encodedPath: string,
  probe: ProbeResult,
): Promise<string> {
  try {
    if (!await isFinishedEncode(encodedPath, probe)) throw new Error('Encoded file length does not match the source')
    const durationSec = Math.floor((await probeFile(encodedPath)).durationSec ?? 0)
    const finalPath = await replacer(id, srcPath, encodedPath, durationSec)
    for (const [key, p] of readyMap) {
      if (p === srcPath || p === encodedPath) readyMap.set(key, finalPath)
    }
    return finalPath
  } catch (err) {
    console.error('[mediaProxy] replace original failed:', srcPath, err)
    return encodedPath
  }
}

function planProxy(
  id: number,
  filePath: string,
  key: string,
  onProgress: (p: ProxyProgress) => void,
  caps?: PlaybackCaps,
): Promise<Plan> {
  return (async (): Promise<Plan> => {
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
    if (isNativelyPlayable(ext, probe, caps)) {
      readyMap.set(key, filePath)
      onProgress({
        id,
        mode: 'ready',
        durationSec: probe.durationSec ?? undefined,
        message: 'native',
      })
      return { ready: filePath }
    }

    // A video stream that can be copied skips transcode; audio that can be copied skips audio-encode.
    const vc = (probe.videoCodec ?? '').toLowerCase()
    const pf = (probe.pixFmt ?? '').toLowerCase()
    const desktopVideo = vc === 'h264' && (!pf || pf === 'yuv420p')
    const videoCompat = caps
      ? caps.video.includes(vc) && (!pf || pf === 'yuv420p' || (caps.tenBit && pf === 'yuv420p10le'))
      : desktopVideo
    const srcAudio = (probe.audioCodec ?? '').toLowerCase()
    const audioCodecs = caps?.audio ?? MP4_AUDIO_CODECS
    const audioCompat = !srcAudio || audioCodecs.includes(srcAudio)

    // A LAN proxy that copies a stream the desktop cannot play (HEVC, AC3...) gets its own file so the two never overwrite each other
    const stem = cacheKey(id, stat)
    const lanOnly = !!caps && videoCompat
      && (!desktopVideo || (audioCompat && !!srcAudio && !MP4_AUDIO_CODECS.includes(srcAudio)))
    const name = `${stem}${lanOnly ? '_lan' : ''}.mp4`

    // If the video cannot be copied, remux and audio-encode tiers are useless — go straight to transcode
    // If the audio cannot be copied, remux (-c copy) would be silent, so start at audio-encode
    const tiers: Tier[] = !videoCompat
      ? TIERS.filter((t) => t.mode === 'transcode')
      : audioCompat
        ? TIERS
        : TIERS.filter((t) => t.mode !== 'remux')

    // Only LAN player (Quest) encodes replace the original; desktop ones only exist when mpv fails and stay in the cache
    const replacer = caps ? originalReplacer : null
    if (replacer) {
      const encodedPath = path.join(path.dirname(filePath), path.parse(filePath).name + ENCODING_SUFFIX)
      // A finished encode left by an earlier swap that failed (file was open, and so on): swap without encoding again
      if (await isFinishedEncode(encodedPath, probe)) {
        const ready = await replaceOriginal(replacer, id, filePath, encodedPath, probe)
        readyMap.set(key, ready)
        onProgress({ id, mode: 'ready', durationSec: probe.durationSec ?? undefined, message: 'cache' })
        return { ready }
      }
      await fs.promises.unlink(encodedPath).catch(() => {})
      return { outPath: encodedPath, probe, tiers, replacer }
    }

    const outPath = path.join(cacheDir, name)

    // Cache hit (drop an older remux cache that copied audio and went silent, then rebuild it)
    try {
      const s = await fs.promises.stat(outPath)
      const cachedAudio = s.size > 0 && !audioCompat
        ? ((await probeFile(outPath).catch(() => null))?.audioCodec ?? '').toLowerCase()
        : ''
      if (s.size > 0 && (!cachedAudio || audioCodecs.includes(cachedAudio))) {
        readyMap.set(key, outPath)
        onProgress({
          id,
          mode: 'ready',
          durationSec: probe.durationSec ?? undefined,
          message: 'cache',
        })
        return { ready: outPath }
      }
    } catch { /* missing → create it */ }

    cleanupOtherCachesFor(id, [`${stem}.mp4`, `${stem}_lan.mp4`])
    return { outPath, probe, tiers, replacer: null }
  })()
}

// ─────────────────────────────────────────────────────────────────────────────
// Queue
// ─────────────────────────────────────────────────────────────────────────────
function activeJob(key: string): QueueJob | undefined {
  return jobs.find((j) => j.key === key && (j.status === 'queued' || j.status === 'running'))
}

/** structural: the queue order or a status changed, so waiting jobs get a new ahead count */
function queueChanged(structural: boolean): void {
  if (structural) {
    let ahead = jobs.filter((j) => j.status === 'running').length
    for (const j of jobs) {
      if (j.status !== 'queued') continue
      for (const cb of j.listeners) cb({ id: j.id, mode: 'queued', ahead })
      ahead++
    }
  }
  queueListener?.()
}

function emit(job: QueueJob, p: ProxyProgress): void {
  for (const cb of job.listeners) cb(p)
}

function settle(job: QueueJob, err: Error | null): void {
  const waiters = job.waiters.splice(0)
  for (const w of waiters) {
    if (err) w.reject(err)
    else w.resolve(job.outPath)
  }
}

function pump(): void {
  if (jobs.some((j) => j.status === 'running')) return
  const next = jobs.find((j) => j.status === 'queued')
  if (next) void runJob(next)
}

async function runJob(job: QueueJob): Promise<void> {
  const run = ++job.run
  const live = () => job.run === run && job.status === 'running'
  job.status = 'running'
  job.timeSec = undefined
  job.error = undefined
  queueChanged(true)

  // Wait for hardware-encoder detection (resolves immediately if it already finished)
  if (encoderDetectionPromise) {
    try { await encoderDetectionPromise } catch { /* ignore */ }
  }

  let lastStderr = ''
  for (const tier of job.tiers) {
    if (!live()) break
    job.mode = tier.mode
    job.timeSec = undefined
    emit(job, { id: job.id, mode: tier.mode, durationSec: job.durationSec })
    queueChanged(false)
    const r = await runTier(tier, job.filePath, job.outPath, job.probe, (p) => {
      if (!live()) return
      job.timeSec = p.timeSec
      if (p.durationSec) job.durationSec = p.durationSec
      emit(job, p)
      queueChanged(false)
    }, job.id, (cp) => { job.cp = cp }, !!job.replacer)
    if (job.run !== run) return
    job.cp = null
    if (r.ok && live()) {
      if (job.replacer) {
        const encodedPath = job.outPath
        job.outPath = await replaceOriginal(job.replacer, job.id, job.filePath, encodedPath, job.probe)
        if (job.outPath !== encodedPath) {
          job.filePath = job.outPath
          job.fileName = path.basename(job.outPath)
        }
      }
      readyMap.set(job.key, job.outPath)
      job.status = 'done'
      emit(job, { id: job.id, mode: 'ready', durationSec: job.durationSec })
      settle(job, null)
      queueChanged(true)
      pump()
      return
    }
    lastStderr = r.stderr
    try { await fs.promises.unlink(job.outPath) } catch { /* ignore */ }
    if (job.run !== run) return
  }

  if (live()) {
    job.status = 'failed'
    job.error = `ffmpeg failed: ${lastStderr.split('\n').slice(-5).join(' | ')}`
    emit(job, { id: job.id, mode: 'error', message: 'All ffmpeg tiers failed' })
    settle(job, new Error(job.error))
  }
  queueChanged(true)
  pump()
}

/** The original or a cached proxy, or the queue job for this file (added when missing). priority 'now' moves a waiting job to the front. */
async function queueProxy(
  id: number,
  filePath: string,
  onProgress: (p: ProxyProgress) => void,
  caps: PlaybackCaps | undefined,
  priority: 'now' | 'later',
): Promise<{ ready: string } | QueueJob> {
  const key = readyKey(id, !!caps)
  let job = activeJob(key)
  if (!job) {
    let plan = planning.get(key)
    if (!plan) {
      plan = planProxy(id, filePath, key, onProgress, caps)
      planning.set(key, plan)
      plan.finally(() => planning.delete(key)).catch(() => {})
    }
    const r = await plan
    if ('ready' in r) return r
    job = activeJob(key)
    if (!job) {
      job = {
        key,
        id,
        lan: !!caps,
        fileName: path.basename(filePath),
        status: 'queued',
        mode: r.tiers[0].mode,
        durationSec: r.probe.durationSec ?? undefined,
        filePath,
        outPath: r.outPath,
        probe: r.probe,
        tiers: r.tiers,
        replacer: r.replacer,
        cp: null,
        run: 0,
        listeners: new Set(),
        waiters: [],
      }
      // A retried or finished entry for the same file is replaced by the new job
      const old = jobs.findIndex((j) => j.key === key)
      if (old !== -1) jobs.splice(old, 1)
      jobs.push(job)
    }
  }

  if (priority === 'now' && job.status === 'queued') {
    jobs.splice(jobs.indexOf(job), 1)
    const firstQueued = jobs.findIndex((j) => j.status === 'queued')
    jobs.splice(firstQueued === -1 ? jobs.length : firstQueued, 0, job)
  }
  queueChanged(true)
  pump()
  return job
}

/**
 * Get a playable file for this item: the original or a cached proxy right away, otherwise wait for the queued ffmpeg job
 * (moved ahead of every waiting job, since someone is waiting on screen).
 */
export async function prepareProxy(
  id: number,
  filePath: string,
  onProgress: (p: ProxyProgress) => void,
  options?: { direct?: boolean; caps?: PlaybackCaps },
): Promise<string> {
  // Play-only: serve the original with no probe or transcode (the renderer retries the normal path if playback fails)
  if (options?.direct) {
    readyMap.set(readyKey(id, !!options.caps), filePath)
    return filePath
  }

  const job = await queueProxy(id, filePath, onProgress, options?.caps, 'now')
  if ('ready' in job) return job.ready
  if (job.status === 'done') return job.outPath
  const done = new Promise<string>((resolve, reject) => job.waiters.push({ resolve, reject }))
  job.listeners.add(onProgress)
  if (job.status === 'queued') {
    const ahead = jobs.filter((j) => j.status === 'running').length
      + jobs.slice(0, jobs.indexOf(job)).filter((j) => j.status === 'queued').length
    onProgress({ id, mode: 'queued', ahead })
  }
  try {
    return await done
  } finally {
    job.listeners.delete(onProgress)
  }
}

/** true when the file plays now; otherwise it is appended to the queue (nothing waits on it) */
export async function enqueueProxy(id: number, filePath: string, caps?: PlaybackCaps): Promise<boolean> {
  const job = await queueProxy(id, filePath, () => {}, caps, 'later')
  return 'ready' in job || job.status === 'done'
}

export function listProxyQueue(): ProxyQueueItem[] {
  return jobs.map(({ key, id, lan, filePath, fileName, status, mode, timeSec, durationSec, error }) =>
    ({ key, id, lan, filePath, fileName, status, mode, timeSec, durationSec, error }))
}

export function onProxyQueueChange(cb: () => void): void {
  queueListener = cb
}

export function cancelProxyJob(key: string): void {
  const job = activeJob(key)
  if (!job) return
  job.status = 'cancelled'
  if (job.cp && !job.cp.killed) {
    try { job.cp.kill() } catch { /* ignore */ }
  }
  settle(job, new Error('cancelled'))
  queueChanged(true)
  pump()
}

export function retryProxyJob(key: string): void {
  const job = jobs.find((j) => j.key === key)
  if (!job || (job.status !== 'failed' && job.status !== 'cancelled')) return
  job.status = 'queued'
  job.error = undefined
  job.timeSec = undefined
  job.mode = job.tiers[0].mode
  queueChanged(true)
  pump()
}

/** Remove one finished entry, or every finished entry when key is omitted */
export function removeProxyJobs(key?: string): void {
  for (let i = jobs.length - 1; i >= 0; i--) {
    const j = jobs[i]
    if ((key === undefined || j.key === key) && j.status !== 'queued' && j.status !== 'running') jobs.splice(i, 1)
  }
  queueChanged(true)
}

/** Drop this item's queue entries and transcode cache when the file is deleted */
export function deleteProxyCache(id: number): void {
  for (const lan of [false, true]) {
    const key = readyKey(id, lan)
    cancelProxyJob(key)
    removeProxyJobs(key)
    readyMap.delete(key)
  }
  cleanupOtherCachesFor(id, [])
}

export function isFfmpegAvailable(): boolean {
  return !!ffmpegPath && fs.existsSync(ffmpegPath)
}

export function isProbeAvailable(): boolean {
  return !!ffprobePath && fs.existsSync(ffprobePath)
}

/** Full media duration in seconds, or null when ffprobe cannot read it. */
export function probeDurationSec(filePath: string): Promise<number | null> {
  return probeFile(filePath).then((probe) => {
    const dur = probe.durationSec
    return dur != null && dur > 0 ? dur : null
  }).catch(() => null)
}
