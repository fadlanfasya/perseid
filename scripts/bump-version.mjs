import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEMVER_RX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

export function computeNextVersion(currentVersion, target) {
  const cleanCurrent = String(currentVersion).trim().replace(/^v/i, '')
  const match = SEMVER_RX.exec(cleanCurrent)
  if (!match) {
    throw new Error(`Current version "${currentVersion}" is not valid semver.`)
  }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])

  const arg = String(target ?? '').trim()
  if (!arg) {
    throw new Error('Specify a bump type (patch, minor, major) or an explicit semver (e.g. 0.2.0).')
  }
  if (arg === 'patch') return `${major}.${minor}.${patch + 1}`
  if (arg === 'minor') return `${major}.${minor + 1}.0`
  if (arg === 'major') return `${major + 1}.0.0`

  const explicit = arg.replace(/^v/i, '')
  if (!SEMVER_RX.test(explicit)) {
    throw new Error(`Invalid target version "${target}". Use patch, minor, major, or X.Y.Z.`)
  }
  return explicit
}

export function getVersionTargets() {
  return [
    {
      path: 'package.json',
      update(content, nextVersion) {
        const parsed = JSON.parse(content)
        parsed.version = nextVersion
        return JSON.stringify(parsed, null, 2) + '\n'
      }
    },
    {
      path: 'packages/cli/package.json',
      update(content, nextVersion) {
        const parsed = JSON.parse(content)
        parsed.version = nextVersion
        return JSON.stringify(parsed, null, 2) + '\n'
      }
    },
    {
      path: 'desktop/wails.json',
      update(content, nextVersion) {
        const parsed = JSON.parse(content)
        if (!parsed.info) parsed.info = {}
        parsed.info.productVersion = nextVersion
        return JSON.stringify(parsed, null, 2) + '\n'
      }
    },
    {
      path: 'desktop/app.go',
      update(content, nextVersion) {
        return content.replace(
          /const appVersion = "[^"]+"/,
          `const appVersion = "${nextVersion}"`
        )
      }
    },
    {
      path: 'desktop/build/windows/installer/perseid.nsi',
      update(content, nextVersion) {
        return content.replace(
          /!define APP_VERSION "[^"]+"/,
          `!define APP_VERSION "${nextVersion}"`
        )
      }
    },
    {
      path: 'src/mcp/server.ts',
      update(content, nextVersion) {
        return content.replace(
          /version:\s*options\.version\s*\?\?\s*'[^']+'/,
          `version: options.version ?? '${nextVersion}'`
        )
      }
    },
    {
      path: 'website/index.html',
      update(content, nextVersion) {
        return content
          .replace(/Perseid Setup \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.exe/g, `Perseid Setup ${nextVersion}.exe`)
          .replace(/Perseid-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-portable\.exe/g, `Perseid-${nextVersion}-portable.exe`)
      }
    },
    {
      path: 'README.md',
      update(content, nextVersion) {
        return content
          .replace(/Perseid Setup \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.exe/g, `Perseid Setup ${nextVersion}.exe`)
          .replace(/Perseid-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?-portable\.exe/g, `Perseid-${nextVersion}-portable.exe`)
          .replace(/\*\*v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? released\*\*/g, `**v${nextVersion} released**`)
      }
    }
  ]
}

export function bumpWorkspaceVersion(rootDir, targetArg, { dryRun = false } = {}) {
  const pkgPath = resolve(rootDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const currentVersion = pkg.version
  const nextVersion = computeNextVersion(currentVersion, targetArg)

  const changedFiles = []
  for (const entry of getVersionTargets()) {
    const absPath = resolve(rootDir, entry.path)
    if (!existsSync(absPath)) continue
    const before = readFileSync(absPath, 'utf8')
    const after = entry.update(before, nextVersion)
    if (after !== before) {
      if (!dryRun) {
        writeFileSync(absPath, after, 'utf8')
      }
      changedFiles.push(entry.path)
    }
  }

  return { currentVersion, nextVersion, changedFiles, dryRun }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const target = args.find((a) => !a.startsWith('--'))

  if (!target) {
    console.error('Usage: npm run version:bump -- <patch|minor|major|X.Y.Z> [--dry-run]')
    process.exit(1)
  }

  try {
    const result = bumpWorkspaceVersion(resolve('.'), target, { dryRun })
    console.log(
      `${dryRun ? '[dry-run] ' : ''}Perseid version: ${result.currentVersion} -> ${result.nextVersion}`
    )
    for (const file of result.changedFiles) {
      console.log(`  updated ${file}`)
    }
    if (!dryRun) {
      console.log('')
      console.log('Next release steps:')
      console.log(`  git add -A && git commit -m "chore(release): v${result.nextVersion}"`)
      console.log(`  git tag v${result.nextVersion} && git push origin master --tags`)
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
