import { build } from 'vite'
import { builtinModules } from 'node:module'
import fs from 'node:fs/promises'
import path from 'node:path'

const entry = path.resolve('src/cli/index.ts')
const outDir = path.resolve('out/cli')
const outFile = path.join(outDir, 'index.cjs')
const cliPkgDir = path.resolve('packages/cli')

await build({
  configFile: false,
  logLevel: 'warn',
  build: {
    outDir,
    emptyOutDir: true,
    ssr: entry,
    target: 'node20',
    minify: false,
    rollupOptions: {
      external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
      output: {
        format: 'cjs',
        entryFileNames: 'index.cjs'
      }
    }
  }
})

let content = await fs.readFile(outFile, 'utf8')
if (!content.startsWith('#!/usr/bin/env node')) {
  content = `#!/usr/bin/env node\n${content}`
  await fs.writeFile(outFile, content, 'utf8')
}

try {
  await fs.chmod(outFile, 0o755)
} catch {
  // chmod is a no-op on Windows
}

// Sync built bundle, license, and version into publishable packages/cli
await fs.mkdir(cliPkgDir, { recursive: true })
const cliOutFile = path.join(cliPkgDir, 'index.cjs')
await fs.copyFile(outFile, cliOutFile)
try {
  await fs.chmod(cliOutFile, 0o755)
} catch {
  // chmod is a no-op on Windows
}

const rootLicense = path.resolve('LICENSE')
try {
  await fs.copyFile(rootLicense, path.join(cliPkgDir, 'LICENSE'))
} catch {
  // Ignore if root LICENSE is absent
}

const cliPkgJsonPath = path.join(cliPkgDir, 'package.json')
try {
  const [rootPkgRaw, cliPkgRaw] = await Promise.all([
    fs.readFile(path.resolve('package.json'), 'utf8'),
    fs.readFile(cliPkgJsonPath, 'utf8')
  ])
  const rootPkg = JSON.parse(rootPkgRaw)
  const cliPkg = JSON.parse(cliPkgRaw)
  if (rootPkg.version && cliPkg.version !== rootPkg.version) {
    cliPkg.version = rootPkg.version
    await fs.writeFile(cliPkgJsonPath, `${JSON.stringify(cliPkg, null, 2)}\n`, 'utf8')
  }
} catch {
  // Ignore if packages/cli/package.json does not exist yet
}

console.log(`Built Perseid CLI binary -> ${outFile}`)
console.log(`Synced publishable CLI package -> ${cliPkgDir}`)
