import { app, screen, type BrowserWindow } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

type Bounds = { x: number; y: number; width: number; height: number }
type State = Bounds & { isMaximized?: boolean }

function filePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json')
}

function readAll(): Record<string, State> {
  try {
    const raw = fs.readFileSync(filePath(), 'utf8')
    const o = JSON.parse(raw)
    return typeof o === 'object' && o !== null ? (o as Record<string, State>) : {}
  } catch {
    return {}
  }
}

function writeAll(o: Record<string, State>): void {
  try {
    fs.mkdirSync(path.dirname(filePath()), { recursive: true })
    fs.writeFileSync(filePath(), JSON.stringify(o, null, 2), 'utf8')
  } catch {
    /* ignore */
  }
}

// Treat the window as on-screen if any part overlaps a display work area
function isVisibleOnSomeDisplay(b: Bounds): boolean {
  return screen.getAllDisplays().some((d) => {
    const wa = d.workArea
    return (
      b.x < wa.x + wa.width &&
      b.x + b.width > wa.x &&
      b.y < wa.y + wa.height &&
      b.y + b.height > wa.y
    )
  })
}

export type WindowStateResult = {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized: boolean
}

export function getWindowState(
  key: string,
  defaultWidth: number,
  defaultHeight: number,
): WindowStateResult {
  const saved = readAll()[key]
  if (saved && Number.isFinite(saved.width) && Number.isFinite(saved.height)) {
    const width = Math.round(saved.width)
    const height = Math.round(saved.height)
    if (
      Number.isFinite(saved.x) &&
      Number.isFinite(saved.y) &&
      isVisibleOnSomeDisplay({ x: saved.x, y: saved.y, width, height })
    ) {
      return {
        x: Math.round(saved.x),
        y: Math.round(saved.y),
        width,
        height,
        isMaximized: !!saved.isMaximized,
      }
    }
    // If the saved position is off-screen (monitor unplugged, etc.), restore size only and let the OS place the window
    return { width, height, isMaximized: !!saved.isMaximized }
  }
  return { width: defaultWidth, height: defaultHeight, isMaximized: false }
}

export function trackWindowState(win: BrowserWindow, key: string): void {
  let timer: NodeJS.Timeout | null = null

  const save = (): void => {
    if (win.isDestroyed()) return
    // While maximized or fullscreen, store the normal bounds used on restore
    const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds()
    const all = readAll()
    all[key] = {
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      isMaximized: win.isMaximized(),
    }
    writeAll(all)
  }

  const schedule = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(save, 400)
  }

  win.on('resize', schedule)
  win.on('move', schedule)
  win.on('close', () => {
    if (timer) clearTimeout(timer)
    save()
  })
}
