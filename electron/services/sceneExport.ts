import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ffmpegPathImport from 'ffmpeg-static'

function asarToUnpacked(p: string | null | undefined): string | null {
  if (!p) return null
  return p.replace('app.asar', 'app.asar.unpacked')
}

const ffmpegPath = asarToUnpacked((ffmpegPathImport as unknown as string | null) ?? null)

export type SceneEncodeProgress = {
  phase: 'encode'
  /** 0~100 */
  percentage: number
  timeSec: number
  totalSec: number
}

function parseTimeSec(line: string): number | null {
  const m = line.match(/time=(\d+):(\d+):(\d+)(?:\.(\d+))?/)
  if (!m) return null
  const h = parseInt(m[1]!, 10)
  const mi = parseInt(m[2]!, 10)
  const s = parseInt(m[3]!, 10)
  const frac = m[4] ? parseInt(m[4].padEnd(3, '0').slice(0, 3), 10) / 1000 : 0
  return h * 3600 + mi * 60 + s + frac
}

/**
 * Encode the cut (startSec–endSec) to H.264/AAC MP4 at a max width (aspect preserved).
 * faststart moves the moov atom, so write a temp file and read it back as a Buffer instead of a pipe.
 */
export async function encodeSceneClip(
  inputPath: string,
  startSec: number,
  endSec: number,
  maxWidth: number,
  onProgress?: (p: SceneEncodeProgress) => void,
): Promise<Buffer> {
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
    throw new Error('ffmpeg binary not found')
  }
  if (!fs.existsSync(inputPath)) {
    throw new Error('Source file not found')
  }

  const start = Math.max(0, startSec)
  const len = Math.max(0.1, endSec - start)
  const width = Math.max(64, Math.floor(maxWidth))

  const outPath = path.join(
    os.tmpdir(),
    `penijoy-scene-${Date.now()}-${Math.random().toString(36).slice(2)}.mp4`,
  )

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'info',
    '-ss', String(start),
    '-i', inputPath,
    '-t', String(len),
    // Scale down only when wider than iw (no upscale); height is even (-2)
    '-vf', `scale='min(${width},iw)':-2`,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '24',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    outPath,
  ]

  await new Promise<void>((resolve, reject) => {
    const cp = spawn(ffmpegPath!, args, { windowsHide: true })
    let err = ''
    cp.stderr.on('data', (b: Buffer) => {
      const text = b.toString('utf8')
      err += text
      if (err.length > 8000) err = err.slice(-8000)
      const t = parseTimeSec(text)
      if (t != null) {
        const pct = Math.min(100, Math.max(0, (t / len) * 100))
        onProgress?.({ phase: 'encode', percentage: pct, timeSec: t, totalSec: len })
      }
    })
    cp.on('error', reject)
    cp.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(err.trim().split('\n').slice(-4).join(' | ') || `ffmpeg exit ${code}`))
    })
  })

  try {
    const buf = await fs.promises.readFile(outPath)
    if (!buf.length) throw new Error('Empty encoded video')
    onProgress?.({ phase: 'encode', percentage: 100, timeSec: len, totalSec: len })
    return buf
  } finally {
    fs.promises.unlink(outPath).catch(() => {})
  }
}

export function isSceneExportAvailable(): boolean {
  return !!ffmpegPath && fs.existsSync(ffmpegPath)
}
