import { describe, expect, it } from 'vitest'
import { resolve } from 'node:path'
import { bumpWorkspaceVersion, computeNextVersion } from '../scripts/bump-version.mjs'

describe('centralized version bump script', () => {
  it('computes patch, minor, major, and explicit semver versions', () => {
    expect(computeNextVersion('0.1.0', 'patch')).toBe('0.1.1')
    expect(computeNextVersion('0.1.0', 'minor')).toBe('0.2.0')
    expect(computeNextVersion('0.1.0', 'major')).toBe('1.0.0')
    expect(computeNextVersion('0.1.0', 'v0.3.0-beta.1')).toBe('0.3.0-beta.1')
    expect(() => computeNextVersion('0.1.0', 'invalid')).toThrow()
  })

  it('dry-runs across all synchronized workspace version files without writing', () => {
    const res = bumpWorkspaceVersion(resolve('.'), 'minor', { dryRun: true })
    expect(res.nextVersion).toBe(computeNextVersion(res.currentVersion, 'minor'))
    expect(res.dryRun).toBe(true)
    expect(res.changedFiles).toEqual(
      expect.arrayContaining([
        'package.json',
        'packages/cli/package.json',
        'desktop/wails.json',
        'desktop/app.go',
        'desktop/build/windows/installer/perseid.nsi',
        'src/mcp/server.ts',
        'website/index.html',
        'README.md'
      ])
    )
  })
})
