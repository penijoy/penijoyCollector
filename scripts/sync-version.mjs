/**
 * Sync APP_VERSION in src/config.ts to package.json version
 * (used by electron-builder ../release/${version} and artifactName)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const configPath = path.join(root, 'src', 'config.ts')
const pkgPath = path.join(root, 'package.json')

const configSrc = fs.readFileSync(configPath, 'utf8')
const match = configSrc.match(/export\s+const\s+APP_VERSION\s*=\s*['"]([^'"]+)['"]/)
if (!match) {
  console.error('APP_VERSION not found in src/config.ts')
  process.exit(1)
}

const version = match[1]
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
if (pkg.version === version) {
  console.log(`version already ${version}`)
  process.exit(0)
}

pkg.version = version
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
console.log(`package.json version → ${version}`)
