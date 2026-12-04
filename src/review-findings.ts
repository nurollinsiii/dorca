import type { ReviewCounterexample, ReviewVerdict } from './relay-format'
import { sanitizeUntrustedText } from './security'

export interface ReviewFinding extends ReviewCounterexample {
  id: string
  summary: string
  evidence: string
}

export interface ResolvedFinding {
  id: string
  evidence: string
}

const findingId = /^[a-z0-9][a-z0-9_-]{0,63}$/i
const detailLimits = { summary: 800, evidence: 1200, input: 600, expected: 600, actual: 600, fileHint: 200 }

// Verdict fields share a line-oriented Markdown representation in saved contracts.
export function reviewField(value: string, limit: number): string {
  return sanitizeUntrustedText(value.replace(/\s*[\r\n]+\s*/g, ' '), limit)
}

export function counterexampleOf(finding: ReviewFinding): ReviewCounterexample {
  const { input, expected, actual, fileHint, convertedToTest } = finding
  return { input, expected, actual, fileHint, convertedToTest }
}

export function openReviewFindings(review: ReviewVerdict): ReviewFinding[] {
  if (review.findings) return review.findings
  return review.verdict === 'FAIL' && review.counterexample
    ? [{ id: 'legacy-1', summary: review.summary, evidence: review.evidence, ...review.counterexample }]
    : []
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseFindingReport(open: unknown, resolved: unknown): {
  findings: ReviewFinding[]; resolvedFindings: ResolvedFinding[]
} | null {
  if (!Array.isArray(open) || !Array.isArray(resolved)) return null
  const ids = new Set<string>()
  function takeId(item: unknown): item is Record<string, unknown> & {id: string} {
    if (!isObject(item) || typeof item.id !== 'string' || !findingId.test(item.id) || ids.has(item.id)) return false
    ids.add(item.id)
    return true
  }
  const findings: ReviewFinding[] = []
  for (const item of open) {
    if (!takeId(item)) return null
    const finding: ReviewFinding = {
      id: item.id, summary: '', evidence: '', input: '', expected: '', actual: '', fileHint: '', convertedToTest: false
    }
    for (const field of Object.keys(detailLimits) as (keyof typeof detailLimits)[]) {
      const value = item[field]
      if (typeof value !== 'string') return null
      finding[field] = reviewField(value, detailLimits[field])
      if (!finding[field] && field !== 'fileHint') return null
    }
    findings.push(finding)
  }
  const resolvedFindings: ResolvedFinding[] = []
  for (const item of resolved) {
    if (!takeId(item) || typeof item.evidence !== 'string') return null
    const evidence = reviewField(item.evidence, detailLimits.evidence)
    if (!evidence) return null
    resolvedFindings.push({ id: item.id, evidence })
  }
  return { findings, resolvedFindings }
}

/** A structured blocker may only disappear when a reviewer supplies resolution evidence for its ID. */
export function reconcileReviewFindings(previous: ReviewVerdict, incoming: ReviewVerdict): ReviewVerdict {
  if (!previous.findings && !incoming.findings) return incoming
  const prior = openReviewFindings(previous)
  const resolved = incoming.resolvedFindings ?? []
  const closed = new Set(resolved.map(item => item.id))
  const open = new Map(prior.filter(item => !closed.has(item.id)).map(item => [item.id, item]))
  for (const finding of openReviewFindings(incoming)) {
    let id = finding.id
    if (!incoming.findings) {
      // Old pasted FAIL verdicts have no ID. Preserve independent open findings.
      const match = prior.find(item => item.input === finding.input && item.expected === finding.expected)
      let index = 1
      if (match) id = match.id
      else while (open.has(id)) id = 'legacy-' + ++index
    }
    const old = open.get(id)
    const sameExample = old && (['input', 'expected', 'actual', 'fileHint'] as const).every(k => old[k] === finding[k])
    open.set(id, { ...finding, id, convertedToTest: Boolean(sameExample && old.convertedToTest) })
  }
  const findings = [...open.values()]
  const first = findings[0]
  return {
    ...incoming,
    verdict: first ? 'FAIL' : incoming.verdict,
    summary: first && incoming.verdict === 'PASS'
      ? 'Awaiting verification for ' + findings.map(item => item.id).join(', ') + '.'
      : incoming.summary,
    counterexample: first ? counterexampleOf(first) : null,
    findings,
    resolvedFindings: resolved
  }
}

export function describeReviewFinding(finding: ReviewFinding): string {
  return [
    finding.id + ' — ' + finding.summary,
    'Evidence: ' + finding.evidence, 'Input: ' + finding.input, 'Expected: ' + finding.expected,
    'Actual: ' + finding.actual, 'File: ' + finding.fileHint
  ].join('\n')
}
