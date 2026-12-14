import { build } from 'vite'
import { builtinModules } from 'node:module'
import fs from 'node:fs/promises'
import path from 'node:path'

const entry = path.resolve('src/cli/index.ts')
const outDir = path.resolve('out/cli')
const outFile = path.join(outDir, 'index.cjs')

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

console.log(`Built Perseid CLI binary -> ${outFile}`)
