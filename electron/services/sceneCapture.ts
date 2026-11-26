import { spawn } from 'node:child_process'
import fs from 'node:fs'
import ffmpegPathImport from 'ffmpeg-static'

function asarToUnpacked(p: string | null | undefined): string | null {
  if (!p) return null
  return p.replace('app.asar', 'app.asar.unpacked')
}

const ffmpegPath = asarToUnpacked((ffmpegPathImport as unknown as string | null) ?? null)

export type SceneCaptureProgress = {
  phase: 'capture'
  current: number
  total: number
  timeSec: number
}

export type SceneCaptureResult = {
  thumb: Buffer
  screenshots: Buffer[]
  timestamps: number[]
}

export function buildCaptureTimestamps(startSec: number, endSec: number): number[] {
  const start = Math.max(0, startSec)
  const end = Math.max(start, endSec)
  const set = new Set<number>([start, end])
  for (let t = start + 60; t < end; t += 60) set.add(t)
  return [...set].sort((a, b) => a - b)
}

export type SceneCaptureFrameOptions = {
  maxWidth?: number
}

function captureFrameOnce(
  inputPath: string,
  timeSec: number,
  options?: SceneCaptureFrameOptions,
  accurate = false,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
      reject(new Error('ffmpeg binary not found'))
      return
    }
    const chunks: Buffer[] = []
    const maxWidth = options?.maxWidth && options.maxWidth > 0
      ? Math.floor(options.maxWidth)
      : 0
    // Limit the read window with -t. Without it, a broken stream yields no frame and decode errors run to EOF.
    const args = ['-hide_banner', '-loglevel', 'error']
    if (accurate) {
      args.push('-i', inputPath, '-ss', String(timeSec), '-t', '10')
    } else {
      args.push('-ss', String(timeSec), '-t', '10', '-i', inputPath)
    }
    args.push('-map', '0:v:0', '-frames:v', '1')
    if (maxWidth > 0) {
      args.push('-vf', `scale='min(iw,${maxWidth})':-2`)
    }
    args.push(
      '-q:v', '2',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1',
    )
    const cp = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => cp.kill(), 20_000)
    cp.stdout.on('data', (b: Buffer) => chunks.push(b))
    let err = ''
    cp.stderr.on('data', (b) => {
      if (err.length < 500) err += b.toString('utf8')
    })
    cp.on('error', (e) => { clearTimeout(timer); reject(e) })
    cp.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(err.trim().slice(0, 300) || `ffmpeg exit ${code}`))
        return
      }
      const buf = Buffer.concat(chunks)
      if (!buf.length) {
        reject(new Error('Empty frame buffer'))
        return
      }
      resolve(buf)
    })
  })
}

export async function captureSceneFrame(
  inputPath: string,
  timeSec: number,
  options?: SceneCaptureFrameOptions,
): Promise<Buffer> {
  try {
    return await captureFrameOnce(inputPath, timeSec, options)
  } catch {
    return captureFrameOnce(inputPath, timeSec, options, true)
  }
}

/** Cut end frame. If the end is the last moment of the video (= duration) there is no frame to decode, so retry one second earlier. */
export async function captureSceneEndFrame(
  inputPath: string,
  startSec: number,
  endSec: number,
  options?: SceneCaptureFrameOptions,
): Promise<Buffer> {
  try {
    return await captureSceneFrame(inputPath, endSec, options)
  } catch {
    return captureSceneFrame(inputPath, Math.max(startSec, endSec - 1), options)
  }
}

export async function captureSceneFrames(
  inputPath: string,
  startSec: number,
  endSec: number,
  onProgress?: (p: SceneCaptureProgress) => void,
): Promise<SceneCaptureResult> {
  if (!fs.existsSync(inputPath)) {
    throw new Error('Source file not found')
  }

  const timestamps = buildCaptureTimestamps(startSec, endSec)
  const buffers: Buffer[] = []

  for (let i = 0; i < timestamps.length; i++) {
    const timeSec = timestamps[i]!
    onProgress?.({ phase: 'capture', current: i + 1, total: timestamps.length, timeSec })
    buffers.push(i === timestamps.length - 1
      ? await captureSceneEndFrame(inputPath, startSec, timeSec)
      : await captureSceneFrame(inputPath, timeSec))
  }

  if (!buffers.length) {
    throw new Error('No frames captured')
  }

  return {
    thumb: buffers[0]!,
    screenshots: buffers.slice(1),
    timestamps,
  }
}

export function isSceneCaptureAvailable(): boolean {
  return !!ffmpegPath && fs.existsSync(ffmpegPath)
}
