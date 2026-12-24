export function computeNextVersion(currentVersion: string, target: string): string
export function bumpWorkspaceVersion(
  rootDir: string,
  targetArg: string,
  options?: { dryRun?: boolean }
): {
  currentVersion: string
  nextVersion: string
  changedFiles: string[]
  dryRun: boolean
}
