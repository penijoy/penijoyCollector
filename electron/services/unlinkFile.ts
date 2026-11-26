import { execFile } from 'node:child_process'
import fs from 'node:fs'

// Explorer thumbnail extraction. A hung host holds the video without FILE_SHARE_DELETE,
// and Windows then returns ERROR_ACCESS_DENIED (Node: EPERM) from unlink.
const THUMBNAIL_HOST_CLSID = '{AB8902B4-09CA-4BB6-B78D-A8F59079A8D5}'

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function unlinkOnce(filePath: string): Promise<NodeJS.ErrnoException | null> {
  return fs.promises.unlink(filePath).then(
    () => null,
    (err: NodeJS.ErrnoException) => err,
  )
}

function isLocked(err: NodeJS.ErrnoException): boolean {
  return err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES'
}

function releaseThumbnailHost(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const cmd = [
    `$id = '${THUMBNAIL_HOST_CLSID}'`,
    `$ps = @(Get-CimInstance Win32_Process -Filter "Name = 'dllhost.exe'" | Where-Object { $_.CommandLine -like ('*' + $id + '*') })`,
    `if ($ps.Count -eq 0) { exit 2 }`,
    `$ps | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
    `exit 0`,
  ].join('; ')
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true, timeout: 15000 },
      (err) => resolve(!err),
    )
  })
}

/** ENOENT (already gone) counts as success. Only when Explorer's thumbnail host holds the lock, stop that host and retry once. */
export async function unlinkMediaFile(filePath: string): Promise<{ ok: true } | { ok: false; error: string }> {
  let err = await unlinkOnce(filePath)
  if (!err || err.code === 'ENOENT') return { ok: true }

  if (isLocked(err)) {
    for (let i = 0; i < 3; i++) {
      await delay(150 * (i + 1))
      err = await unlinkOnce(filePath)
      if (!err || err.code === 'ENOENT') return { ok: true }
      if (!err || !isLocked(err)) break
    }
    if (err && isLocked(err) && await releaseThumbnailHost()) {
      for (let i = 0; i < 5; i++) {
        err = await unlinkOnce(filePath)
        if (!err || err.code === 'ENOENT') return { ok: true }
        if (!isLocked(err)) break
        await delay(100)
      }
    }
  }

  if (err && isLocked(err)) {
    return { ok: false, error: 'File is open in another program. Close it and try again.' }
  }
  return { ok: false, error: err ? String(err) : 'Delete failed' }
}
