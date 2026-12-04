import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { TestRunResult } from './protocol'
import { sanitizeUntrustedText } from './security'
import { summarizeTestOutput } from './test-evidence'
import { baselineRevision, runBaselineTests, type TestPolicy } from './test-sandbox'

interface Baseline {
  fingerprint: string
  passed: boolean
  failedTestIds: string[]
  failureListComplete: boolean
}

export function compareFailureIds(commit: string, current: readonly string[], base: Baseline): string {
  const existing = new Set(base.failedTestIds)
  const known = current.filter(id => existing.has(id))
  const unmatched = current.filter(id => !existing.has(id))
  const lines = [`Baseline ${commit.slice(0, 12)} · same Docker image and full command`]
  if (base.passed) lines.push('The clean base passed.')
  if (unmatched.length) {
    const label = base.passed || base.failureListComplete ? 'Failing only on this change' : 'Unclassified (base failure list incomplete)'
    lines.push(`${label} (${unmatched.length}): ${unmatched.join(', ')}`)
  }
  if (known.length) lines.push(`Also failing on the base (${known.length}): ${known.join(', ')}`)
  return lines.map(line => line.length > 1600 ? line.slice(0, 1600) + '…' : line).join('\n')
}

export async function appendBaselineComparison(
  workspace: string, policy: TestPolicy, run: TestRunResult, storage: OrcaWorkerApi['storage'], signal?: AbortSignal
): Promise<string> {
  const ids = run.failedTestIds ?? []
  if (run.passed || run.kind === 'focused' || policy.mode === 'local' || !ids.length) return run.outputExcerpt
  try {
    const commit = await baselineRevision(workspace, policy, signal)
    const key = 'verificationBaseline:' + createHash('sha256').update(workspace).digest('hex')
    const fingerprint = createHash('sha256').update(JSON.stringify([commit, policy.image, run.command, policy.testTimeoutMinutes])).digest('hex')
    let base = await storage.get(key) as Baseline | null
    if (base?.fingerprint !== fingerprint || !Array.isArray(base.failedTestIds)) {
      const output = await runBaselineTests(workspace, policy, commit, signal)
      const evidence = summarizeTestOutput(output.stdout, output.stderr)
      base = { fingerprint, passed: output.exitCode === 0, failedTestIds: evidence.failedTestIds,
        failureListComplete: evidence.failureListComplete }
      if (base.passed || base.failureListComplete) await storage.set(key, { ...base })
    }
    return compareFailureIds(commit, ids, base) + '\n\n' + run.outputExcerpt
  } catch (error) {
    signal?.throwIfAborted()
    const reason = sanitizeUntrustedText(error instanceof Error ? error.message : String(error), 240)
    return 'Baseline comparison unavailable: ' + reason + '\n\n' + run.outputExcerpt
  }
}
