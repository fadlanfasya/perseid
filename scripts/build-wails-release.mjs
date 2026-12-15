import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve('.')
const DESKTOP_DIR = join(ROOT, 'desktop')
const OUT_DIR = join(ROOT, 'dist-wails')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const version = pkg.version || '0.1.0'

function run(cmd, args, cwd = ROOT) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
  if (res.status !== 0) {
    process.exit(res.status ?? 1)
  }
}

function findMakeNsis() {
  const candidates = [
    process.env.MAKENSIS_PATH,
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe'
  ].filter(Boolean)

  for (const c of candidates) {
    if (existsSync(c)) return c
  }

  // Check PATH
  try {
    const found = execFileSync('where.exe', ['makensis.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean)
    if (found && existsSync(found)) return found
  } catch {
    // Not on PATH
  }

  // Check electron-builder local NSIS cache
  const ebCache = join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache')
  if (existsSync(ebCache)) {
    const stack = [ebCache]
    while (stack.length > 0) {
      const dir = stack.pop()
      let entries = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name.toLowerCase().includes('nsis') || dir.toLowerCase().includes('nsis')) {
            stack.push(full)
          }
        } else if (entry.name.toLowerCase() === 'makensis.exe') {
          return full
        }
      }
    }
  }

  return null
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex').toUpperCase()
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

console.log(`==> Building Perseid v${version} (Wails Go + WebView2)...`)
run('npm', ['run', 'typecheck'])
run('npm', ['run', 'build:wails:ui'])
run('wails', ['build', '-skipbindings', '-ldflags', '"-s -w"'], DESKTOP_DIR)

const builtExe = join(DESKTOP_DIR, 'build', 'bin', 'Perseid.exe')
if (!existsSync(builtExe)) {
  console.error(`Expected built executable not found: ${builtExe}`)
  process.exit(1)
}

mkdirSync(OUT_DIR, { recursive: true })
const portableName = `Perseid-${version}-portable.exe`
const setupName = `Perseid Setup ${version}.exe`
const portableOut = join(OUT_DIR, portableName)
const setupOut = join(OUT_DIR, setupName)

copyFileSync(builtExe, portableOut)
console.log(`==> Portable binary ready: ${portableOut} (${formatMB(statSync(portableOut).size)})`)

const makensis = findMakeNsis()
if (!makensis) {
  console.error('Could not locate makensis.exe (install NSIS or set MAKENSIS_PATH).')
  process.exit(1)
}
console.log(`==> Packaging NSIS installer with: ${makensis}`)

const nsiScript = join(DESKTOP_DIR, 'build', 'windows', 'installer', 'perseid.nsi')
const iconPath = join(DESKTOP_DIR, 'build', 'windows', 'icon.ico')
const nsisRes = spawnSync(
  makensis,
  [
    `/DAPP_VERSION=${version}`,
    `/DAPP_EXE_PATH=${builtExe}`,
    `/DAPP_ICON_PATH=${iconPath}`,
    `/DOUT_FILE=${setupOut}`,
    nsiScript
  ],
  { stdio: 'inherit' }
)
if (nsisRes.status !== 0) {
  process.exit(nsisRes.status ?? 1)
}

const setupSize = statSync(setupOut).size
const portableSize = statSync(portableOut).size
const setupHash = sha256File(setupOut)
const portableHash = sha256File(portableOut)

const sums = [
  `${setupHash}  ${setupName}`,
  `${portableHash}  ${portableName}`
].join('\n') + '\n'
writeFileSync(join(OUT_DIR, 'SHA256SUMS.txt'), sums, 'utf8')

console.log('')
console.log('=== Perseid Wails Windows Release Artifacts ===')
console.log(`  Installer : ${setupOut} (${formatMB(setupSize)})`)
console.log(`  Portable  : ${portableOut} (${formatMB(portableSize)})`)
console.log('')
console.log('SHA-256:')
console.log(sums.trim())
