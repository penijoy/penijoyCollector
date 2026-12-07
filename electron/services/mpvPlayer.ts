import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow, screen } from 'electron'

export type MpvBounds = { x: number; y: number; width: number; height: number }

type Role = 'main' | 'preview'

type Session = {
  webContentsId: number
  role: Role
  proc: ReturnType<typeof spawn>
  ipc: MpvIpc
  win: BrowserWindow
  bounds: MpvBounds
  shown: boolean
  disposed: boolean
  time: number
  paused: boolean
  duration: number
  loaded: Promise<void>
  resolveLoaded: () => void
  rejectLoaded: (err: Error) => void
  follow: NodeJS.Timeout | null
  placeQueued: boolean
  seekPending: { time: number; exact: boolean } | null
  seekActive: boolean
}

const sessions = new Map<string, Session>()
const sessionFile = new WeakMap<Session, string>()
const windowHooks = new Set<number>()

function key(webContentsId: number, role: Role): string {
  return `${webContentsId}:${role}`
}

export function findMpvBinary(): string | null {
  const candidates = [
    process.env.MPV_PATH,
    path.join(process.resourcesPath, 'mpv', 'mpv.exe'),
    path.join(app.getAppPath(), 'vendor', 'mpv', 'mpv.exe'),
  ]
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  try {
    const out = spawnSync('where.exe', ['mpv'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
    const line = out.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.toLowerCase().endsWith('mpv.exe'))
    if (line && fs.existsSync(line)) return line
  } catch { /* mpv is not installed */ }
  const local = [
    path.join(process.env.LOCALAPPDATA ?? '', 'mpv', 'mpv.exe'),
    path.join(process.env.PROGRAMFILES ?? '', 'mpv', 'mpv.exe'),
    'C:\\mpv\\mpv.exe',
  ]
  const wingetRoot = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages')
  if (fs.existsSync(wingetRoot)) {
    for (const dir of fs.readdirSync(wingetRoot)) {
      if (!/mpv/i.test(dir)) continue
      local.push(path.join(wingetRoot, dir, 'mpv.exe'))
    }
  }
  for (const candidate of local) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return null
}

class MpvIpc {
  private buf = ''
  private nextId = 1
  private pending = new Map<number, { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  private socket: net.Socket | null = null
  onProperty: (name: string, data: unknown) => void = () => {}
  onEvent: (name: string, msg: Record<string, unknown>) => void = () => {}

  connect(pipe: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(pipe)
      this.socket = socket
      const fail = (err: Error) => {
        socket.removeListener('connect', ok)
        reject(err)
      }
      const ok = () => {
        socket.removeListener('error', fail)
        socket.on('data', (chunk) => this.onData(chunk))
        socket.on('error', () => {})
        resolve()
      }
      socket.once('connect', ok)
      socket.once('error', fail)
    })
  }

  request(command: unknown[]): Promise<unknown> {
    const requestId = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`mpv timeout: ${JSON.stringify(command)}`))
      }, 8000)
      this.pending.set(requestId, { resolve, reject, timer })
      this.socket?.write(`${JSON.stringify({ request_id: requestId, command })}\n`)
    })
  }

  close() {
    this.socket?.destroy()
    this.socket = null
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('mpv closed'))
    }
    this.pending.clear()
  }

  private onData(chunk: Buffer) {
    this.buf += chunk.toString('utf8')
    let nl = this.buf.indexOf('\n')
    while (nl >= 0) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      nl = this.buf.indexOf('\n')
      if (!line) continue
      let msg: Record<string, unknown>
      try { msg = JSON.parse(line) as Record<string, unknown> } catch { continue }
      const requestId = typeof msg.request_id === 'number' ? msg.request_id : 0
      const pending = requestId ? this.pending.get(requestId) : undefined
      if (pending) {
        clearTimeout(pending.timer)
        this.pending.delete(requestId)
        if (typeof msg.error === 'string' && msg.error !== 'success') pending.reject(new Error(msg.error))
        else pending.resolve(msg.data)
        continue
      }
      if (msg.event === 'property-change') this.onProperty(String(msg.name ?? ''), msg.data)
      else if (typeof msg.event === 'string') this.onEvent(msg.event, msg)
    }
  }
}

let placeBusy = false
let hostProc: ChildProcessWithoutNullStreams | null = null
let hostReady: Promise<void> | null = null
let hostBuf = ''
const hostWaiters: Array<(line: string) => void> = []

function hostScript(): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Text;
using System.Runtime.InteropServices;
public static class PjMpv {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern IntPtr SetParent(IntPtr child, IntPtr parent);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int X, int Y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lp, int nMax);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int index);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int index, IntPtr value);
  static EnumProc topProc = OnMpv;
  static EnumProc childProc = OnChild;
  static int wantPid;
  static int mode;
  static IntPtr found;
  static int foundArea;
  static IntPtr render;
  static int renderArea;
  public static bool OnMpv(IntPtr h, IntPtr l) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    if ((int)pid != wantPid) return true;
    var name = new StringBuilder(64);
    GetClassName(h, name, 64);
    if (name.ToString() != "mpv") return true;
    if (mode == 2) {
      if (h != found) ShowWindow(h, 0);
      return true;
    }
    RECT r;
    if (!GetWindowRect(h, out r)) return true;
    int area = Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
    if (area >= foundArea) { foundArea = area; found = h; }
    return true;
  }
  public static bool OnChild(IntPtr h, IntPtr l) {
    var sb = new StringBuilder(256);
    GetClassName(h, sb, 256);
    if (sb.ToString().IndexOf("Chrome_RenderWidgetHostHWND") >= 0) {
      RECT r;
      if (GetWindowRect(h, out r)) {
        int area = Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
        if (area >= renderArea) { renderArea = area; render = h; }
      }
    }
    EnumChildWindows(h, childProc, IntPtr.Zero);
    return true;
  }
  public static IntPtr FindMpv(int procId, IntPtr parent) {
    wantPid = procId;
    found = IntPtr.Zero;
    foundArea = -1;
    mode = 0;
    EnumWindows(topProc, IntPtr.Zero);
    if (found != IntPtr.Zero) return found;
    if (parent != IntPtr.Zero) {
      mode = 1;
      EnumChildWindows(parent, topProc, IntPtr.Zero);
    }
    if (found != IntPtr.Zero) return found;
    try {
      var p = Process.GetProcessById(procId);
      p.Refresh();
      IntPtr main = p.MainWindowHandle;
      if (main == IntPtr.Zero) return IntPtr.Zero;
      var name = new StringBuilder(64);
      GetClassName(main, name, 64);
      if (name.ToString() == "mpv") return main;
      return IntPtr.Zero;
    } catch { return IntPtr.Zero; }
  }
  public static void HideOthers(int procId, IntPtr keep, IntPtr parent) {
    wantPid = procId;
    found = keep;
    mode = 2;
    EnumWindows(topProc, IntPtr.Zero);
    if (parent != IntPtr.Zero) EnumChildWindows(parent, topProc, IntPtr.Zero);
  }
  public static IntPtr FindRender(IntPtr root) {
    render = IntPtr.Zero;
    renderArea = -1;
    EnumChildWindows(root, childProc, IntPtr.Zero);
    return render;
  }
  public static void Place(IntPtr child, IntPtr parent, int sx, int sy, int w, int h) {
    long style = GetWindowLongPtr(child, -16).ToInt64();
    style &= ~0x00CF0000L;
    style &= ~unchecked((long)0x80000000);
    style |= 0x40000000L | 0x10000000L | 0x08000000L;
    SetWindowLongPtr(child, -16, new IntPtr(style));
    long ex = GetWindowLongPtr(child, -20).ToInt64();
    ex |= 0x08000000L | 0x20L;
    ex &= ~0x00040000L;
    SetWindowLongPtr(child, -20, new IntPtr(ex));
    SetParent(child, parent);
    POINT pt = new POINT();
    pt.X = sx;
    pt.Y = sy;
    ScreenToClient(parent, ref pt);
    SetWindowPos(child, IntPtr.Zero, pt.X, pt.Y, w, h, 112);
  }
  public static void Move(IntPtr child, IntPtr parent, int sx, int sy, int w, int h) {
    POINT pt = new POINT();
    pt.X = sx;
    pt.Y = sy;
    ScreenToClient(parent, ref pt);
    SetWindowPos(child, IntPtr.Zero, pt.X, pt.Y, w, h, 84);
  }
  public static void Fit(IntPtr child, IntPtr parent, int sx, int sy, int w, int h) {
    long style = GetWindowLongPtr(child, -16).ToInt64();
    long ex = GetWindowLongPtr(child, -20).ToInt64();
    bool embedded = (style & 0x40000000L) != 0 && (style & 0x08000000L) != 0 && (ex & 0x20L) != 0 && GetParent(child) == parent;
    if (!embedded) Place(child, parent, sx, sy, w, h);
    else Move(child, parent, sx, sy, w, h);
  }
}
"@
[Console]::Out.WriteLine('READY')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line -or $line -eq 'quit') { break }
  try {
    $p = $line.Split(' ')
    $procId = [int]$p[1]
    $root = [IntPtr]::new([int64]$p[6])
    $hwnd = [PjMpv]::FindMpv($procId, $root)
    if ($hwnd -eq [IntPtr]::Zero) { [Console]::Out.WriteLine('MISS'); continue }
    if ($p[0] -eq 'hide') {
      [PjMpv]::ShowWindow($hwnd, 0) | Out-Null
      [Console]::Out.WriteLine('OK')
      continue
    }
    [PjMpv]::Fit($hwnd, $root, [int]$p[2], [int]$p[3], [int]$p[4], [int]$p[5])
    [PjMpv]::HideOthers($procId, $hwnd, $root)
    [Console]::Out.WriteLine('OK')
  } catch {
    [Console]::Out.WriteLine('ERR')
  }
}
`
}

function ensureHost(): Promise<void> {
  if (hostProc && hostProc.exitCode === null && !hostProc.killed && hostReady) return hostReady
  hostBuf = ''
  hostWaiters.length = 0
  const scriptPath = path.join(os.tmpdir(), 'penijoy-mpv-host.ps1')
  fs.writeFileSync(scriptPath, hostScript(), 'utf8')
  const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  hostProc = proc
  hostReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mpv window host timeout')), 8000)
    const take = (line: string) => {
      if (line === 'READY') {
        clearTimeout(timer)
        resolve()
        return
      }
      const waiter = hostWaiters.shift()
      if (waiter) waiter(line)
    }
    proc.stdout.on('data', (chunk: Buffer) => {
      hostBuf += chunk.toString('utf8')
      let nl = hostBuf.indexOf('\n')
      while (nl >= 0) {
        const line = hostBuf.slice(0, nl).trim()
        hostBuf = hostBuf.slice(nl + 1)
        nl = hostBuf.indexOf('\n')
        if (line) take(line)
      }
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    proc.on('exit', () => {
      hostProc = null
      hostReady = null
    })
  })
  return hostReady
}

function hostCommand(line: string): Promise<string> {
  return ensureHost().then(() => new Promise((resolve) => {
    const timer = setTimeout(() => resolve('ERR'), 2000)
    hostWaiters.push((result) => {
      clearTimeout(timer)
      resolve(result)
    })
    hostProc?.stdin.write(`${line}\n`)
  }))
}

function editorHwnd(win: BrowserWindow): string {
  return win.getNativeWindowHandle().readBigInt64LE(0).toString()
}

function screenRect(win: BrowserWindow, bounds: MpvBounds) {
  const content = win.getContentBounds()
  return screen.dipToScreenRect(win, {
    x: Math.round(content.x + bounds.x),
    y: Math.round(content.y + bounds.y),
    width: Math.max(0, Math.round(bounds.width)),
    height: Math.max(0, Math.round(bounds.height)),
  })
}

function requestPlace(session: Session) {
  if (session.disposed || session.win.isDestroyed()) return
  if (placeBusy) {
    session.placeQueued = true
    return
  }
  void placeSession(session)
}

async function placeSession(session: Session): Promise<boolean> {
  if (session.disposed || session.win.isDestroyed()) return false
  if (placeBusy) {
    session.placeQueued = true
    return false
  }
  const pid = session.proc.pid
  if (!pid) return false
  placeBusy = true
  let ok = false
  try {
    const root = editorHwnd(session.win)
    if (!session.shown || session.bounds.width < 2 || session.bounds.height < 2) {
      await hostCommand(`hide ${pid} 0 0 0 0 ${root}`).catch(() => {})
      return false
    }
    const rect = screenRect(session.win, session.bounds)
    const result = await hostCommand(`place ${pid} ${rect.x} ${rect.y} ${rect.width} ${rect.height} ${root}`).catch(() => 'ERR')
    if (result === 'ERR') console.error('[mpv] failed to embed the player window')
    ok = result === 'OK'
    return ok
  } finally {
    placeBusy = false
    const again = session.placeQueued && !session.disposed
    session.placeQueued = false
    const next = again ? session : [...sessions.values()].find((item) => item.placeQueued && !item.disposed)
    if (next && !next.disposed && !next.win.isDestroyed()) {
      next.placeQueued = false
      void placeSession(next)
    }
  }
}

function hookWindow(win: BrowserWindow, webContentsId: number) {
  if (windowHooks.has(webContentsId)) return
  windowHooks.add(webContentsId)
  const reposition = () => {
    for (const role of ['main', 'preview'] as const) {
      const session = sessions.get(key(webContentsId, role))
      if (session && !session.disposed) requestPlace(session)
    }
  }
  win.on('move', reposition)
  win.on('resize', reposition)
  win.on('maximize', reposition)
  win.on('unmaximize', reposition)
  win.on('focus', reposition)
  win.on('minimize', () => {
    for (const role of ['main', 'preview'] as const) {
      const session = sessions.get(key(webContentsId, role))
      const pid = session?.proc.pid
      if (pid) void hostCommand(`hide ${pid} 0 0 0 0 ${editorHwnd(win)}`).catch(() => {})
    }
  })
  win.on('restore', reposition)
  win.on('closed', () => {
    windowHooks.delete(webContentsId)
    closeMpv(webContentsId)
  })
}

function emitState(session: Session, immediate = false) {
  if (session.disposed || session.win.isDestroyed()) return
  const channel = session.role === 'preview' ? 'mpv-preview-time' : 'mpv-state'
  // Read paused/time at send time. Capturing a throttled time-pos payload early during playback
  // can deliver a late paused:false after a pause, which flickers the button and offsets the toggle by one step.
  const send = () => {
    if (session.disposed || session.win.isDestroyed()) return
    session.win.webContents.send(channel, {
      time: session.time,
      paused: session.paused,
      duration: session.duration,
    })
  }
  if (immediate) {
    send()
    return
  }
  const timerKey = `${session.webContentsId}:${session.role}`
  if (emitTimers.has(timerKey)) return
  emitTimers.set(timerKey, setTimeout(() => {
    emitTimers.delete(timerKey)
    send()
  }, 50))
}

const emitTimers = new Map<string, NodeJS.Timeout>()

function bindIpc(session: Session) {
  session.ipc.onProperty = (name, data) => {
    if (name === 'time-pos' && typeof data === 'number' && Number.isFinite(data)) {
      session.time = data
      emitState(session)
    } else if (name === 'pause') {
      session.paused = data !== false
      emitState(session, true)
    } else if (name === 'duration' && typeof data === 'number' && data > 0) {
      session.duration = data
      emitState(session, true)
    }
  }
  session.ipc.onEvent = (name, msg) => {
    if (name === 'file-loaded') session.resolveLoaded()
    if (name === 'end-file' && msg.reason === 'error') {
      session.rejectLoaded(new Error(typeof msg.file_error === 'string' ? msg.file_error : 'mpv could not open the file'))
    }
  }
}

async function connectIpc(pipeName: string): Promise<MpvIpc> {
  const ipc = new MpvIpc()
  let last: unknown
  for (let i = 0; i < 40; i++) {
    try {
      await ipc.connect(pipeName)
      return ipc
    } catch (err) {
      last = err
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  throw last instanceof Error ? last : new Error('mpv IPC did not open')
}

let playerSpawnSeq = 0

async function spawnPlayer(opts: {
  webContentsId: number
  role: Role
  win: BrowserWindow
  filePath: string
  bounds: MpvBounds
  muted: boolean
  startSec: number
}): Promise<Session> {
  const bin = findMpvBinary()
  if (!bin) throw new Error('mpv.exe was not found')
  // A reloaded editor keeps its webContentsId while the previous mpv may still hold its pipe
  const pipeName = `\\\\.\\pipe\\penijoy-mpv-${opts.webContentsId}-${opts.role}-${++playerSpawnSeq}`
  const rect = screenRect(opts.win, opts.bounds)
  const proc = spawn(bin, [
    '--no-config',
    '--no-terminal',
    '--idle=yes',
    '--force-window=immediate',
    '--keep-open=yes',
    '--pause=yes',
    '--no-border',
    '--no-osc',
    '--osd-level=0',
    '--no-input-default-bindings',
    '--input-vo-keyboard=no',
    '--cursor-autohide=no',
    '--no-window-dragging',
    '--vo=gpu',
    '--gpu-context=d3d11',
    '--hwdec=auto',
    '--keepaspect-window=no',
    '--no-auto-window-resize',
    `--volume=${opts.muted ? 0 : 100}`,
    `--input-ipc-server=${pipeName}`,
    `--title=Penijoy Player`,
    `--geometry=${Math.max(1, rect.width)}x${Math.max(1, rect.height)}+${Math.max(0, rect.x)}+${Math.max(0, rect.y)}`,
  ], { windowsHide: false, stdio: 'ignore' })

  let resolveLoaded: () => void = () => {}
  let rejectLoaded: (err: Error) => void = () => {}
  const loaded = new Promise<void>((resolve, reject) => {
    resolveLoaded = resolve
    rejectLoaded = reject
  })
  loaded.catch(() => {})
  const ipc = await connectIpc(pipeName).catch((err) => {
    proc.kill()
    throw err
  })
  const session: Session = {
    webContentsId: opts.webContentsId,
    role: opts.role,
    proc,
    ipc,
    win: opts.win,
    bounds: opts.bounds,
    shown: true,
    disposed: false,
    time: opts.startSec,
    paused: true,
    duration: 0,
    loaded,
    resolveLoaded,
    rejectLoaded,
    follow: null,
    placeQueued: false,
    seekPending: null,
    seekActive: false,
  }
  sessions.set(key(opts.webContentsId, opts.role), session)
  sessionFile.set(session, opts.filePath)
  bindIpc(session)
  hookWindow(opts.win, opts.webContentsId)
  void pumpPlace(session)
  proc.on('exit', () => {
    if (!session.disposed) {
      session.disposed = true
      sessions.delete(key(opts.webContentsId, opts.role))
      if (opts.role === 'main' && !opts.win.isDestroyed()) {
        opts.win.webContents.send('mpv-failed', { error: 'mpv exited' })
      }
    }
  })
  await ipc.request(['observe_property', 1, 'time-pos'])
  await ipc.request(['observe_property', 2, 'pause'])
  await ipc.request(['observe_property', 3, 'duration'])
  if (opts.muted) await ipc.request(['set_property', 'mute', true])
  await ipc.request(['loadfile', opts.filePath, 'replace'])
  await Promise.race([
    loaded,
    new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error('Timed out opening the file in mpv')), 8000)),
  ])
  if (opts.startSec > 0) await ipc.request(['seek', opts.startSec, 'absolute+exact']).catch(() => {})
  if (!session.follow) {
    session.follow = setInterval(() => {
      if (session.disposed) {
        if (session.follow) clearInterval(session.follow)
        session.follow = null
        return
      }
      requestPlace(session)
    }, 150)
  }
  return session
}

async function pumpPlace(session: Session) {
  for (let i = 0; i < 25 && !session.disposed; i++) {
    if (await placeSession(session)) return
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
}

function destroySession(session: Session) {
  if (session.disposed) return
  session.disposed = true
  if (session.follow) clearInterval(session.follow)
  session.follow = null
  sessions.delete(key(session.webContentsId, session.role))
  session.rejectLoaded(new Error('closed'))
  session.ipc.close()
  if (session.proc.exitCode === null && !session.proc.killed) session.proc.kill()
}

export async function openMpv(opts: {
  webContentsId: number
  win: BrowserWindow
  filePath: string
  bounds: MpvBounds
}): Promise<{ ok: true; duration: number } | { ok: false; error: string }> {
  closeMpv(opts.webContentsId)
  try {
    const session = await spawnPlayer({ ...opts, role: 'main', muted: false, startSec: 0 })
    return { ok: true, duration: session.duration }
  } catch (err) {
    closeMpv(opts.webContentsId)
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export function updateMpvBounds(webContentsId: number, role: Role, bounds: MpvBounds) {
  const session = sessions.get(key(webContentsId, role))
  if (!session || session.disposed) return
  session.bounds = bounds
  requestPlace(session)
}

export function setMpvShown(webContentsId: number, role: Role, shown: boolean) {
  const session = sessions.get(key(webContentsId, role))
  if (!session || session.disposed) return
  session.shown = shown
  requestPlace(session)
}

export function playMpv(webContentsId: number, role: Role = 'main') {
  const session = sessions.get(key(webContentsId, role))
  if (!session || session.disposed) return
  session.paused = false
  void session.ipc.request(['set_property', 'pause', false]).catch(() => {})
}

export function pauseMpv(webContentsId: number, role: Role = 'main') {
  const session = sessions.get(key(webContentsId, role))
  if (!session || session.disposed) return
  session.paused = true
  void session.ipc.request(['set_property', 'pause', true]).catch(() => {})
}

export function seekMpv(webContentsId: number, time: number, exact: boolean, role: Role = 'main') {
  const session = sessions.get(key(webContentsId, role))
  if (!session || session.disposed) return
  session.seekPending = { time: Math.max(0, time), exact }
  if (session.seekActive) return
  session.seekActive = true
  const pump = () => {
    const want = session.seekPending
    session.seekPending = null
    if (!want || session.disposed) {
      session.seekActive = false
      return
    }
    void session.ipc.request(['seek', want.time, want.exact ? 'absolute+exact' : 'absolute+keyframes']).then(pump, pump)
  }
  pump()
}

export function setMpvVolume(webContentsId: number, volume01: number, muted: boolean) {
  const session = sessions.get(key(webContentsId, 'main'))
  if (!session || session.disposed) return
  const volume = Math.round(Math.max(0, Math.min(1, volume01)) * 100)
  void session.ipc.request(['set_property', 'volume', volume]).catch(() => {})
  void session.ipc.request(['set_property', 'mute', muted || volume <= 0]).catch(() => {})
}

export function closeMpv(webContentsId: number) {
  for (const role of ['main', 'preview'] as const) {
    const session = sessions.get(key(webContentsId, role))
    if (session) destroySession(session)
  }
  closeMpvStills(`${webContentsId}:`)
}

export async function openMpvPreview(opts: {
  webContentsId: number
  win: BrowserWindow
  bounds: MpvBounds
  time: number
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const main = sessions.get(key(opts.webContentsId, 'main'))
  if (!main || main.disposed) return { ok: false, error: 'Player is not running' }
  const existing = sessions.get(key(opts.webContentsId, 'preview'))
  if (existing && !existing.disposed) {
    existing.bounds = opts.bounds
    existing.shown = true
    existing.time = opts.time
    await existing.ipc.request(['seek', Math.max(0, opts.time), 'absolute+exact']).catch(() => {})
    await existing.ipc.request(['set_property', 'pause', false]).catch(() => {})
    existing.paused = false
    requestPlace(existing)
    return { ok: true }
  }
  try {
    const session = await spawnPlayer({
      webContentsId: opts.webContentsId,
      role: 'preview',
      win: opts.win,
      filePath: mainFile(main),
      bounds: opts.bounds,
      muted: true,
      startSec: Math.max(0, opts.time),
    })
    await session.ipc.request(['set_property', 'pause', false]).catch(() => {})
    session.paused = false
    return { ok: true }
  } catch (err) {
    const preview = sessions.get(key(opts.webContentsId, 'preview'))
    if (preview) destroySession(preview)
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function mainFile(session: Session): string {
  return sessionFile.get(session) ?? ''
}

export function stopMpvPreview(webContentsId: number, kill: boolean) {
  const session = sessions.get(key(webContentsId, 'preview'))
  if (!session) return
  if (kill) {
    destroySession(session)
    return
  }
  session.paused = true
  session.shown = false
  void session.ipc.request(['set_property', 'pause', true]).catch(() => {})
  requestPlace(session)
}

type StillWaiter = { resolve: (buf: Buffer) => void; reject: (err: Error) => void }

type StillGrabber = {
  filePath: string
  dir: string
  proc: ReturnType<typeof spawn>
  ready: Promise<MpvIpc>
  want: { time: number; waiters: StillWaiter[] } | null
  busy: boolean
  lastTime: number
  lastBuf: Buffer | null
  disposed: boolean
}

const stillGrabbers = new Map<string, StillGrabber>()

function readNewStill(dir: string, timeoutMs: number): Promise<Buffer> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    let lastSize = -1
    const tick = () => {
      const name = fs.existsSync(dir) ? fs.readdirSync(dir).sort().pop() : undefined
      if (name) {
        const full = path.join(dir, name)
        const size = fs.statSync(full).size
        if (size > 0 && size === lastSize) {
          const buf = fs.readFileSync(full)
          for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true })
          resolve(buf)
          return
        }
        lastSize = size
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('mpv still timeout'))
        return
      }
      setTimeout(tick, 10)
    }
    tick()
  })
}

function destroyStill(grabber: StillGrabber) {
  if (grabber.disposed) return
  grabber.disposed = true
  for (const [k, item] of stillGrabbers) if (item === grabber) stillGrabbers.delete(k)
  void grabber.ready.then((ipc) => ipc.close(), () => {})
  if (grabber.proc.exitCode === null && !grabber.proc.killed) grabber.proc.kill()
  for (const waiter of grabber.want?.waiters ?? []) waiter.reject(new Error('closed'))
  grabber.want = null
  fs.rmSync(grabber.dir, { recursive: true, force: true })
}

function openStill(slotKey: string, filePath: string, timeSec: number): StillGrabber {
  const bin = findMpvBinary()
  if (!bin) throw new Error('mpv.exe was not found')
  const tag = slotKey.replace(/[^a-z0-9]/gi, '-')
  const dir = path.join(os.tmpdir(), `penijoy-still-${process.pid}-${tag}`)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const pipeName = `\\\\.\\pipe\\penijoy-still-${process.pid}-${tag}`
  const proc = spawn(bin, [
    '--no-config',
    '--no-terminal',
    '--idle=yes',
    '--pause=yes',
    '--keep-open=yes',
    '--no-audio',
    '--hwdec=auto',
    '--hr-seek=yes',
    '--vo=image',
    '--vo-image-format=jpg',
    '--vo-image-jpeg-quality=85',
    `--vo-image-outdir=${dir}`,
    `--input-ipc-server=${pipeName}`,
    `--start=${Math.max(0, timeSec).toFixed(3)}`,
    filePath,
  ], { windowsHide: true, stdio: 'ignore' })
  const grabber: StillGrabber = {
    filePath,
    dir,
    proc,
    ready: connectIpc(pipeName),
    want: null,
    busy: true,
    lastTime: timeSec,
    lastBuf: null,
    disposed: false,
  }
  grabber.ready.catch(() => destroyStill(grabber))
  proc.on('exit', () => destroyStill(grabber))
  stillGrabbers.set(slotKey, grabber)
  return grabber
}

function pumpStill(grabber: StillGrabber) {
  const want = grabber.want
  if (!want || grabber.disposed) {
    grabber.busy = false
    return
  }
  grabber.want = null
  grabber.busy = true
  const finish = (buf: Buffer | null, err?: Error) => {
    if (buf) {
      grabber.lastTime = want.time
      grabber.lastBuf = buf
      for (const waiter of want.waiters) waiter.resolve(buf)
    } else {
      for (const waiter of want.waiters) waiter.reject(err ?? new Error('mpv still failed'))
    }
    pumpStill(grabber)
  }
  if (grabber.lastBuf && Math.abs(want.time - grabber.lastTime) < 0.001) {
    finish(grabber.lastBuf)
    return
  }
  void grabber.ready
    .then((ipc) => ipc.request(['seek', want.time, 'absolute+exact']))
    .then(() => readNewStill(grabber.dir, 4000))
    .then((buf) => finish(buf), (err: Error) => finish(null, err))
}

export function grabMpvFrame(slotKey: string, filePath: string, timeSec: number): Promise<Buffer> {
  const time = Math.max(0, timeSec)
  let grabber = stillGrabbers.get(slotKey)
  if (grabber && grabber.filePath !== filePath) {
    destroyStill(grabber)
    grabber = undefined
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject }
    if (!grabber) {
      let created: StillGrabber
      try {
        created = openStill(slotKey, filePath, time)
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      readNewStill(created.dir, 8000).then((buf) => {
        created.lastTime = time
        created.lastBuf = buf
        resolve(buf)
        pumpStill(created)
      }, (err: Error) => {
        reject(err)
        destroyStill(created)
      })
      return
    }
    for (const old of grabber.want?.waiters ?? []) old.reject(new Error('superseded'))
    grabber.want = { time, waiters: [waiter] }
    if (!grabber.busy) pumpStill(grabber)
  })
}

export function closeMpvStills(prefix: string) {
  for (const [k, grabber] of [...stillGrabbers]) if (k.startsWith(prefix)) destroyStill(grabber)
}

