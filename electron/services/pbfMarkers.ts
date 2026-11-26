import fs from 'node:fs'
import path from 'node:path'

/**
 * Parse a PotPlayer bookmark file (.pbf) into marker times (seconds).
 * Format: each line in the [Bookmark] section is `index=timeMs*title*thumbnailHex`
 * (time unit is milliseconds)
 */
export function parsePbfMarkers(content: string): number[] {
  const lines = content.split(/\r?\n/)
  let inBookmark = false
  const times: number[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('[')) {
      inBookmark = line.toLowerCase() === '[bookmark]'
      continue
    }
    if (!inBookmark) continue
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const value = line.slice(eq + 1)
    if (!value) continue
    const star = value.indexOf('*')
    const msStr = star >= 0 ? value.slice(0, star) : value
    const ms = parseInt(msStr, 10)
    if (!Number.isFinite(ms) || ms < 0) continue
    times.push(ms / 1000)
  }
  return times.sort((a, b) => a - b)
}

/** Detect the BOM and decode with the matching encoding. (.pbf is usually UTF-16 LE) */
function decodePbfBuffer(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.toString('utf16le', 2)
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.subarray(2))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.toString('utf8', 3)
  }
  return buf.toString('utf8')
}

/**
 * Find the .pbf next to the video (same name) and return marker times (seconds).
 * Returns an empty array if the file is missing or unreadable.
 */
export function readPbfMarkersForVideo(videoPath: string): number[] {
  const ext = path.extname(videoPath)
  const pbfPath = videoPath.slice(0, videoPath.length - ext.length) + '.pbf'
  try {
    if (!fs.existsSync(pbfPath)) return []
    return parsePbfMarkers(decodePbfBuffer(fs.readFileSync(pbfPath)))
  } catch {
    return []
  }
}
