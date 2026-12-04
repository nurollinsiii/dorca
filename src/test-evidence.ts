import { parseTestCommandSpec, sanitizeMultilineOutput, validateRelativeWorkspacePath } from './security'
import type { TestRunResult } from './protocol'
import type { RelayContract } from './relay-format'

export function summarizeTestOutput(stdout: string, stderr: string) {
  const output = sanitizeMultilineOutput([stdout, stderr].filter(Boolean).join('\n'), Infinity)
  const lines = output.split('\n')
  const ids = new Set<string>()
  const errors: string[] = []
  let idChars = 0
  let omittedIds = false
  let traceback = ''
  let failureCount: number | undefined
  for (const line of lines) {
    const failure = /^(?:FAILED|ERROR)\s+(.+?)(?:\s+-\s+.*)?$/.exec(line)
    const failedId = failure?.[1]?.trim() ?? /^(?:not ok \d+ - |FAIL\s+|\s*--- FAIL: )(.*?)(?: \(\d+[.\d]*s\))?$/.exec(line)?.[1]?.trim()
    if (failedId && !ids.has(failedId)) {
      if (ids.size < 500 && idChars + failedId.length <= 16_000) {
        ids.add(failedId)
        idChars += failedId.length
      } else omittedIds = true
    }
    const heading = /^_{2,}\s+(.+?)\s+_{2,}$/.exec(line)
    if (heading) traceback = heading[1]!
    if (/^E\s{2,}\S/.test(line) && errors.length < 25) {
      errors.push((traceback ? traceback + ': ' : '') + line.trim().slice(0, 320))
      traceback = ''
    }
    if (/\bin \d+(?:\.\d+)?s\b/.test(line) && /\d+ (?:failed|errors?)\b/.test(line)) {
      failureCount = [...line.matchAll(/(\d+) (?:failed|errors?)\b/g)].reduce((sum, match) => sum + Number(match[1]), 0)
    }
  }
  const failedTestIds = [...ids]
  const failureListComplete = failureCount !== undefined && failureCount === ids.size && !omittedIds
  if (output.length <= 12_000) return { outputExcerpt: output, failedTestIds, failureListComplete }
  const failureSection = failedTestIds.length ? 'Failing tests\n' + failedTestIds.join('\n').slice(0, 2700) + '\n\n' : ''
  const traceSection = errors.length ? 'Tracebacks\n' + errors.join('\n').slice(0, 2300) + '\n\n' : ''
  const excerpt = failureSection + traceSection + output.slice(0, 1200) + '\n… [output omitted] …\n'
  return { outputExcerpt: excerpt + output.slice(-(12_000 - excerpt.length)), failedTestIds, failureListComplete }
}

/** Suggest a narrower pytest invocation only when its runner and selectors are unambiguous. */
export function suggestFocusedTestCommand(contract: Pick<RelayContract, 'testCommand' | 'focusedTestCommand' | 'scope'>): string | null {
  if (contract.focusedTestCommand) return null
  const full = parseTestCommandSpec(contract.testCommand)
  if (!full.ok || full.spec.executable !== 'pytest' || !full.spec.args.every(arg => /^-[qv]+$/.test(arg))) return null
  for (const entry of contract.scope) {
    const relative = validateRelativeWorkspacePath(entry)
    if (!relative || !relative.split('/').slice(0, -1).every(dir => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(dir))) continue
    const test = /^(?:(.+)\/)?(test_[A-Za-z0-9_]+)(\*)?\.py$/.exec(relative)
    if (!test) continue
    // Use pytest's own module/name filter for a test-file prefix. The runner never expands shell globs.
    const args = test[3] ? [test[1] ?? '.', '-k', test[2]!] : [relative]
    const candidate = parseTestCommandSpec([full.spec.display, ...args].join(' '))
    if (candidate.ok) return candidate.spec.display
  }
  return null
}

export function hasPassingFullSuite(contract: RelayContract, run?: TestRunResult | null, relativePath?: string | null): boolean {
  const full = parseTestCommandSpec(contract.testCommand)
  return Boolean(full.ok && run && !run.superseded && run.passed && run.exitCode === 0 && run.kind !== 'focused'
    && (!run.contractId || (run.contractId === contract.id && (!relativePath || run.relativePath === relativePath)))
    && run.command === full.spec.display && /^PASS\b/.test(contract.lastTestStatus) && contract.lastTestStatus.endsWith(' @ ' + run.ranAt))
}
