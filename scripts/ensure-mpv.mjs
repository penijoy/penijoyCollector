/**
 * Check that the portable mpv used in the production package is present.
 * vendor/mpv/ is gitignored, so the build machine must provide it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const mpvExe = path.join(root, 'vendor', 'mpv', 'mpv.exe')
if (!fs.existsSync(mpvExe)) {
  console.error(`Missing ${mpvExe}`)
  console.error('Place a portable mpv build in vendor/mpv before npm run build.')
  process.exit(1)
}
console.log(`mpv ready: ${mpvExe}`)
