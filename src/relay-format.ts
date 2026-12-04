import {
  parseTestCommandSpec,
  sanitizeMultilineOutput,
  sanitizeUntrustedText,
  validateEffortLevel,
  validateExecutionMode,
  validateHarnessId,
  validateMaxFixRounds,
  validateModelId,
  validateRelayId,
  type EffortLevel,
  type ExecutionMode,
  type HarnessId,
  type MaxFixRounds
} from './security'
import { parsePlanningConfig, planningConfigFields, type PlanningConfig, type PlanningProposal, type ProposedField } from './planning'

import { counterexampleOf, openReviewFindings, reconcileReviewFindings, type ReviewFinding, type ResolvedFinding } from './review-findings'

export type RelayPhase = 'plan' | 'implement' | 'review' | 'fix' | 'gate' | 'accepted'
export type VerdictStatus = 'PENDING' | 'PASS' | 'FAIL'

export interface HarnessRoleConfig {
  harness: HarnessId
  model: string
  effort: EffortLevel
}

export interface EdgeCaseItem {
  text: string
  checked: boolean
}

export interface ReviewCounterexample {
  input: string
  expected: string
  actual: string
  fileHint: string
  convertedToTest: boolean
}

export interface ReviewVerdict {
  verdict: VerdictStatus
  summary: string
  evidence: string
  counterexample: ReviewCounterexample | null
  findings?: ReviewFinding[]
  resolvedFindings?: ResolvedFinding[]
}

export interface ExtraMarkdownSection {
  heading: string
  body: string
}

export interface RelayContract {
  relayVersion: 1
  id: string
  title: string
  phase: RelayPhase
  fixRound: number
  maxFixRounds: MaxFixRounds
  implementMode: ExecutionMode
  reviewMode: ExecutionMode
  autoReview?: boolean
  testCommand: string
  focusedTestCommand?: string
  lastTestStatus: string
  implementer: HarnessRoleConfig
  reviewer: HarnessRoleConfig
  updatedAt: string
  goal: string
  scope: string[]
  edgeCases: EdgeCaseItem[]
  review: ReviewVerdict
  handoffLog: string[]
  extraSections: ExtraMarkdownSection[]
  planning?: PlanningConfig
  approvedPlan?: { fingerprint: string; text: string }
}

export interface RelayParseResult {
  isRelayContract: boolean
  contract: RelayContract | null
  lineEnding: '\n' | '\r\n'
}

const VALID_PHASES = new Set<RelayPhase>([
  'plan',
  'implement',
  'review',
  'fix',
  'gate',
  'accepted'
])

export const DEFAULT_GOAL_PLACEHOLDER =
  'Describe the exact objective of this change in 1-3 clear sentences.'
export const DEFAULT_EDGE_CASE_PLACEHOLDER =
  'Describe at least 1 plausible edge case or failure mode that tests must catch.'

export function applyPlanningProposal(
  contract: RelayContract, proposal: PlanningProposal | undefined, fields: readonly ProposedField[]
): RelayContract {
  if (!proposal) return contract
  const existingEdges = contract.edgeCases.filter((item) =>
    item.text.trim() && item.text.trim() !== DEFAULT_EDGE_CASE_PLACEHOLDER)
  const suggestedEdges = proposal.edgeCases
    .filter((text) => text !== DEFAULT_EDGE_CASE_PLACEHOLDER && !existingEdges.some((item) => item.text.trim() === text))
    .map((text) => ({ text, checked: false }))
  const suggestedCommand = parseTestCommandSpec(proposal.testCommand)
  const testCommand = fields.includes('testCommand') && suggestedCommand.ok ? suggestedCommand.spec.display : contract.testCommand
  return {
    ...contract,
    ...(fields.includes('scope') && proposal.scope.length ? { scope: proposal.scope } : {}),
    ...(fields.includes('edgeCases') && suggestedEdges.length ? { edgeCases: [...existingEdges, ...suggestedEdges] } : {}),
    testCommand,
    ...(testCommand !== contract.testCommand ? { lastTestStatus: 'not run' } : {})
  }
}

export function recordReviewVerdict(contract: RelayContract, review: ReviewVerdict): RelayContract {
  const now = new Date().toISOString()
  review = reconcileReviewFindings(contract.review, review)
  const atGate = review.verdict === 'PASS' || contract.fixRound >= contract.maxFixRounds
  return {
    ...contract,
    phase: atGate ? 'gate' : 'review',
    updatedAt: now,
    review,
    handoffLog: [...contract.handoffLog, `${now} [review] Verdict ${review.verdict}: ${review.summary}`]
  }
}

export function createEmptyCounterexample(): ReviewCounterexample {
  return {
    input: '',
    expected: '',
    actual: '',
    fileHint: '',
    convertedToTest: false
  }
}

export function createDefaultRelayContract(overrides: Partial<RelayContract> = {}): RelayContract {
  const now = new Date().toISOString()
  return {
    relayVersion: 1,
    id: overrides.id ? validateRelayId(overrides.id) : 'relay-contract-1',
    title: overrides.title?.trim() || 'Untitled Relay Contract',
    phase: overrides.phase ?? 'plan',
    fixRound: overrides.fixRound ?? 0,
    maxFixRounds: overrides.maxFixRounds ?? 1,
    implementMode: validateExecutionMode(overrides.implementMode, 'interactive', overrides.implementer?.harness),
    reviewMode: validateExecutionMode(overrides.reviewMode, 'headless', overrides.reviewer?.harness),
    ...(overrides.autoReview !== undefined ? { autoReview: overrides.autoReview } : {}),
    testCommand: overrides.testCommand ?? 'npm test',
    ...(overrides.focusedTestCommand ? { focusedTestCommand: overrides.focusedTestCommand } : {}),
    lastTestStatus: overrides.lastTestStatus ?? 'not run',
    implementer: overrides.implementer ?? {
      harness: 'antigravity',
      model: 'claude-sonnet-5-5-high',
      effort: 'high'
    },
    reviewer: overrides.reviewer ?? {
      harness: 'antigravity',
      model: 'gemini-4-hydrogen-high',
      effort: 'high'
    },
    updatedAt: overrides.updatedAt ?? now,
    goal: overrides.goal ?? DEFAULT_GOAL_PLACEHOLDER,
    scope: overrides.scope ?? [
      'Target files or modules in scope',
      'Explicit non-goals / constraints'
    ],
    edgeCases: overrides.edgeCases ?? [
      { text: DEFAULT_EDGE_CASE_PLACEHOLDER, checked: false }
    ],
    review: overrides.review ?? {
      verdict: 'PENDING',
      summary: '',
      evidence: '',
      counterexample: null
    },
    handoffLog: overrides.handoffLog ?? ['Contract initialized.'],
    extraSections: overrides.extraSections ?? [],
    ...(overrides.planning ? { planning: overrides.planning } : {}),
    ...(overrides.approvedPlan ? { approvedPlan: overrides.approvedPlan } : {})
  }
}

/**
 * Extracts raw YAML frontmatter block if the document begins with `---`.
 */
function extractFrontmatter(raw: string): {
  frontmatterRaw: string | null
  bodyRaw: string
  lineEnding: '\n' | '\r\n'
} {
  const lineEnding: '\n' | '\r\n' = raw.includes('\r\n') ? '\r\n' : '\n'
  const normalized = raw.replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/)
  if (!match) {
    return { frontmatterRaw: null, bodyRaw: normalized, lineEnding }
  }
  return {
    frontmatterRaw: match[1] ?? '',
    bodyRaw: match[2] ?? '',
    lineEnding
  }
}

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseSimpleYamlFrontmatter(yaml: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let currentParent: string | null = null
  for (const rawLine of yaml.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.trim() || line.trim().startsWith('#')) continue

    const nestedMatch = line.match(/^\s{2,}([A-Za-z0-9_]+)\s*:\s*(.*)$/)
    if (nestedMatch && currentParent) {
      const parentObj =
        out[currentParent] && typeof out[currentParent] === 'object'
          ? (out[currentParent] as Record<string, string>)
          : {}
      parentObj[nestedMatch[1]!] = unquoteYamlValue(nestedMatch[2] ?? '')
      out[currentParent] = parentObj
      continue
    }

    const topMatch = line.match(/^([A-Za-z0-9_]+)\s*:\s*(.*)$/)
    if (!topMatch) continue
    const key = topMatch[1]!
    const value = (topMatch[2] ?? '').trim()
    if (!value) {
      currentParent = key
      out[key] = {}
    } else {
      currentParent = null
      out[key] = unquoteYamlValue(value)
    }
  }
  return out
}

/**
 * Returns true if the markdown text declares `relayVersion: 1` in YAML frontmatter.
 * Used so normal `.md` files (README.md, PLAN.md) are never silently rewritten on load.
 */
export function isRelayContractMarkdown(raw: string): boolean {
  const { frontmatterRaw } = extractFrontmatter(raw)
  if (!frontmatterRaw) return false
  const parsed = parseSimpleYamlFrontmatter(frontmatterRaw)
  const ver = String(parsed.relayVersion ?? '').trim()
  return ver === '1'
}

export function isNewRelayTemplate(raw: string): boolean {
  const { frontmatterRaw } = extractFrontmatter(raw)
  if (!frontmatterRaw) return false
  const fm = parseSimpleYamlFrontmatter(frontmatterRaw)
  // Earlier Orca + templates were copied verbatim. Upgrade only an untouched copy.
  const current = fm.relayTemplate === '1' && fm.id === 'relay-template'
  const legacy = fm.id === 'relay-contract-1' && fm.updatedAt === '2026-11-15T00:00:00.000Z'
  if (!current && !legacy) return false
  const contract = parseRelayMarkdown(raw).contract
  if (!contract || contract.phase !== 'plan' || contract.fixRound !== 0 || contract.approvedPlan ||
      contract.extraSections.length || contract.review.verdict !== 'PENDING' || contract.review.summary ||
      contract.review.evidence || contract.review.counterexample || contract.lastTestStatus !== 'not run' ||
      contract.handoffLog.length !== 1 || contract.handoffLog[0] !== 'Contract initialized.') return false
  if (current) {
    return contract.title === 'New Relay Task' && !contract.goal && !contract.scope.length && !contract.edgeCases.length
  }
  return contract.title === 'Untitled Relay Contract' && contract.testCommand === 'npm test' && !contract.focusedTestCommand &&
    contract.implementer.harness === 'antigravity' && contract.implementer.model === 'claude-sonnet-5-5-high' &&
    contract.reviewer.harness === 'antigravity' && contract.reviewer.model === 'gemini-4-hydrogen-high' &&
    contract.goal === DEFAULT_GOAL_PLACEHOLDER &&
    contract.scope.join('\n') === 'Target files or modules in scope\nExplicit non-goals / constraints' &&
    contract.edgeCases.length === 1 && contract.edgeCases[0]?.text === DEFAULT_EDGE_CASE_PLACEHOLDER &&
    !contract.edgeCases[0].checked
}

interface ParsedSection {
  heading: string
  body: string
}

function splitMarkdownH2Sections(body: string): {
  preamble: string
  sections: ParsedSection[]
} {
  const lines = body.split('\n')
  const preambleLines: string[] = []
  const sections: ParsedSection[] = []
  let currentHeading: string | null = null
  let currentLines: string[] = []
  let inFence = false

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
    }
    const h2 = !inFence ? line.match(/^##\s+(.+?)\s*$/) : null
    if (h2) {
      if (currentHeading !== null) {
        sections.push({
          heading: currentHeading,
          body: currentLines.join('\n').trim()
        })
      }
      currentHeading = h2[1]!
      currentLines = []
      continue
    }
    if (currentHeading === null) {
      preambleLines.push(line)
    } else {
      currentLines.push(line)
    }
  }

  if (currentHeading !== null) {
    sections.push({
      heading: currentHeading,
      body: currentLines.join('\n').trim()
    })
  }

  return {
    preamble: preambleLines.join('\n').trim(),
    sections
  }
}

function parseBulletLines(body: string): string[] {
  const out: string[] = []
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const bullet = trimmed.match(/^[-*]\s+(.*)$/)
    out.push((bullet ? bullet[1]! : trimmed).trim())
  }
  return out
}

function parseEdgeCases(body: string): EdgeCaseItem[] {
  const items: EdgeCaseItem[] = []
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const taskMatch = trimmed.match(/^[-*]\s+\[([ xX])\]\s+(.*)$/)
    if (taskMatch) {
      items.push({
        checked: taskMatch[1]!.toLowerCase() === 'x',
        text: taskMatch[2]!.trim()
      })
      continue
    }
    const bulletMatch = trimmed.match(/^[-*]\s+(.*)$/)
    if (bulletMatch) {
      items.push({ checked: false, text: bulletMatch[1]!.trim() })
    }
  }
  return items
}

function cleanDashPlaceholder(val: string): string {
  const trimmed = val.trim()
  return trimmed === '-' || trimmed === '—' ? '' : trimmed
}

function parseVerificationSection(
  body: string,
  frontmatterCommand: string
): { testCommand: string; lastTestStatus: string } {
  let testCommand = frontmatterCommand
  let lastTestStatus = 'not run'
  for (const line of body.split('\n')) {
    const cmdMatch = line.match(/^[-*]?\s*Command:\s*`?([^`]+)`?\s*$/i)
    if (cmdMatch && cmdMatch[1]!.trim()) {
      testCommand = cmdMatch[1]!.trim()
      continue
    }
    const statusMatch = line.match(/^[-*]?\s*Last run:\s*(.+)$/i)
    if (statusMatch) {
      lastTestStatus = statusMatch[1]!.trim()
    }
  }
  return { testCommand, lastTestStatus }
}

function parseReviewSection(body: string): ReviewVerdict {
  const result: ReviewVerdict = {
    verdict: 'PENDING',
    summary: '',
    evidence: '',
    counterexample: null
  }

  let cx: ReviewCounterexample | undefined
  let finding: ReviewFinding | undefined
  let resolved: ResolvedFinding | undefined
  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('### ')) {
      cx = undefined
      finding = undefined
      resolved = undefined
      if (/^### Counterexample/i.test(line)) {
        cx = createEmptyCounterexample()
        result.counterexample = cx
      } else if (/^### Blocking Findings$/i.test(line)) {
        result.findings = []
        result.resolvedFindings = []
      } else if (result.findings) {
        const openId = line.match(/^### Finding ([a-z0-9_-]{1,64})$/i)?.[1]
        const closedId = line.match(/^### Resolved ([a-z0-9_-]{1,64})$/i)?.[1]
        if (openId) {
          finding = { id: openId, summary: '', evidence: '', ...createEmptyCounterexample() }
          cx = finding
          result.findings.push(finding)
        } else if (closedId) {
          resolved = { id: closedId, evidence: '' }
          result.resolvedFindings!.push(resolved)
        }
      }
      continue
    }
    const kv = line.match(/^[-*]?\s*(?:\*\*)?([A-Za-z ]+?)(?:\*\*)?\s*:\s*(.*)$/)
    if (!kv) continue
    const key = kv[1]!.trim().toLowerCase()
    const val = cleanDashPlaceholder(kv[2] ?? '')
    if (resolved) {
      if (key === 'evidence') resolved.evidence = val
    } else if (cx) {
      if (key === 'input' || key === 'expected' || key === 'actual') cx[key] = val
      else if (key === 'file hint' || key === 'filehint') cx.fileHint = val
      else if (key === 'converted to test' || key === 'convertedtotest') cx.convertedToTest = val.toLowerCase() === 'true'
      else if (finding && (key === 'summary' || key === 'evidence')) finding[key] = val
    } else if (key === 'verdict') {
      const upper = val.toUpperCase()
      if (upper === 'PASS' || upper === 'FAIL' || upper === 'PENDING') result.verdict = upper
    } else if (key === 'summary' || key === 'evidence') result[key] = val
  }
  if (result.findings?.[0] && result.verdict === 'FAIL') result.counterexample = counterexampleOf(result.findings[0])
  const first = result.counterexample
  if (first && !first.input && !first.expected && !first.actual && !first.fileHint) result.counterexample = null
  return result
}

/**
 * Parses a `.relay.md` contract without discarding unknown H2 sections.
 */
export function parseRelayMarkdown(raw: string): RelayParseResult {
  const { frontmatterRaw, bodyRaw, lineEnding } = extractFrontmatter(raw)
  if (!frontmatterRaw) {
    return { isRelayContract: false, contract: null, lineEnding }
  }

  const fm = parseSimpleYamlFrontmatter(frontmatterRaw)
  if (String(fm.relayVersion ?? '').trim() !== '1') {
    return { isRelayContract: false, contract: null, lineEnding }
  }

  const { preamble, sections } = splitMarkdownH2Sections(bodyRaw)
  const h1Match = preamble.match(/^#\s+(.+?)\s*$/m)

  const implRaw =
    fm.implementer && typeof fm.implementer === 'object'
      ? (fm.implementer as Record<string, unknown>)
      : {}
  const revRaw =
    fm.reviewer && typeof fm.reviewer === 'object'
      ? (fm.reviewer as Record<string, unknown>)
      : {}

  const implementerHarness = validateHarnessId(implRaw.harness)
  const reviewerHarness = validateHarnessId(revRaw.harness)
  const rawPhase = String(fm.phase ?? 'plan').trim().toLowerCase() as RelayPhase
  const phase: RelayPhase = VALID_PHASES.has(rawPhase) ? rawPhase : 'plan'
  const rawFixRound = Number(fm.fixRound ?? 0)
  const fixRound = Number.isFinite(rawFixRound) && rawFixRound >= 0 ? Math.floor(rawFixRound) : 0

  let goal = ''
  let scope: string[] = []
  let edgeCases: EdgeCaseItem[] = []
  let verificationBody = ''
  let review: ReviewVerdict = {
    verdict: 'PENDING',
    summary: '',
    evidence: '',
    counterexample: null
  }
  let handoffLog: string[] = []
  const extraSections: ExtraMarkdownSection[] = []

  const fingerprint = String(fm.planningApproval ?? '')
  const approvedSection = fm.planning && /^[a-f0-9]{64}$/.test(fingerprint)
    ? sections.find((section) => section.heading.trim().toLowerCase() === 'approved plan' &&
      section.body.startsWith(`<!-- relay-plan:${fingerprint} -->\n`))
    : undefined
  for (const section of sections) {
    const key = section.heading.trim().toLowerCase()
    if (key === 'goal') {
      goal = section.body
    } else if (key === 'scope') {
      scope = parseBulletLines(section.body)
    } else if (key === 'edge cases') {
      edgeCases = parseEdgeCases(section.body)
    } else if (key === 'verification') {
      verificationBody = section.body
    } else if (key === 'review verdict') {
      review = parseReviewSection(section.body)
    } else if (key === 'handoff log') {
      handoffLog = parseBulletLines(section.body)
    } else if (section !== approvedSection) {
      extraSections.push(section)
    }
  }

  const fmTestCmd = typeof fm.testCommand === 'string' ? fm.testCommand.trim() : ''
  const verification = parseVerificationSection(verificationBody, fmTestCmd)
  const planning = fm.planning && typeof fm.planning === 'object'
    ? parsePlanningConfig(fm.planning as Record<string, unknown>)
    : undefined
  const approvedPlan = planning ? approvedSection?.body
    .split('\n').slice(1).map((line) => line.replace(/^> ?/, '')).join('\n').trim() : undefined

  const title = sanitizeUntrustedText(
    String(fm.title ?? h1Match?.[1] ?? 'Untitled Relay Contract'),
    160
  )

  const contract: RelayContract = {
    relayVersion: 1,
    id: validateRelayId(fm.id, 'relay-contract-1'),
    title: title || 'Untitled Relay Contract',
    phase,
    fixRound,
    maxFixRounds: validateMaxFixRounds(fm.maxFixRounds, 1),
    implementMode: validateExecutionMode(fm.implementMode, 'interactive', implementerHarness),
    reviewMode: validateExecutionMode(fm.reviewMode, 'headless', reviewerHarness),
    ...(fm.autoReview === true || String(fm.autoReview ?? '').trim().toLowerCase() === 'true'
      ? { autoReview: true }
      : {}),
    testCommand: verification.testCommand || fmTestCmd || 'npm test',
    ...(typeof fm.focusedTestCommand === 'string' && fm.focusedTestCommand.trim() ? { focusedTestCommand: fm.focusedTestCommand.trim() } : {}),
    lastTestStatus: verification.lastTestStatus || 'not run',
    implementer: {
      harness: implementerHarness,
      model: validateModelId(implRaw.model, implementerHarness),
      effort: validateEffortLevel(implRaw.effort, 'high')
    },
    reviewer: {
      harness: reviewerHarness,
      model: validateModelId(revRaw.model, reviewerHarness),
      effort: validateEffortLevel(revRaw.effort, 'high')
    },
    updatedAt:
      typeof fm.updatedAt === 'string' && fm.updatedAt.trim()
        ? fm.updatedAt.trim()
        : new Date().toISOString(),
    goal,
    scope,
    edgeCases,
    review,
    handoffLog,
    extraSections,
    ...(planning ? { planning } : {}),
    ...(approvedPlan ? { approvedPlan: { fingerprint, text: approvedPlan } } : {})
  }

  return { isRelayContract: true, contract, lineEnding }
}

function quoteYamlIfNeeded(value: string): string {
  const cleaned = value.replace(/[\r\n]/g, ' ').trim()
  if (!cleaned) return '""'
  if (/[:#[\]{}&*!|>'"%@`]/.test(cleaned)) {
    return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  }
  return cleaned
}

function dashIfEmpty(value: string): string {
  const cleaned = value.replace(/[\r\n]+/g, ' ').trim()
  return cleaned || '-'
}

/**
 * Serializes a `RelayContract` into clean, Git-friendly `.relay.md` Markdown.
 */
function counterexampleLines(cx: ReviewCounterexample | null): string[] {
  return [
    `- Input: ${dashIfEmpty(cx?.input ?? '')}`, `- Expected: ${dashIfEmpty(cx?.expected ?? '')}`,
    `- Actual: ${dashIfEmpty(cx?.actual ?? '')}`, `- File Hint: ${dashIfEmpty(cx?.fileHint ?? '')}`,
    `- Converted to Test: ${cx?.convertedToTest ? 'true' : 'false'}`
  ]
}

export function serializeRelayMarkdown(
  contract: RelayContract,
  lineEnding: '\n' | '\r\n' = '\n'
): string {
  const lines: string[] = [
    '---',
    'relayVersion: 1',
    `id: ${validateRelayId(contract.id)}`,
    `title: ${quoteYamlIfNeeded(contract.title || 'Untitled Relay Contract')}`,
    `phase: ${contract.phase}`,
    `fixRound: ${Math.max(0, Math.floor(contract.fixRound))}`,
    `maxFixRounds: ${contract.maxFixRounds}`,
    `implementMode: ${contract.implementMode}`,
    `reviewMode: ${contract.reviewMode}`,
    ...(contract.autoReview ? ['autoReview: true'] : []),
    `testCommand: ${quoteYamlIfNeeded(contract.testCommand)}`,
    ...(contract.focusedTestCommand ? [`focusedTestCommand: ${quoteYamlIfNeeded(contract.focusedTestCommand)}`] : []),
    'implementer:',
    `  harness: ${contract.implementer.harness}`,
    `  model: ${quoteYamlIfNeeded(contract.implementer.model)}`,
    `  effort: ${contract.implementer.effort}`,
    'reviewer:',
    `  harness: ${contract.reviewer.harness}`,
    `  model: ${quoteYamlIfNeeded(contract.reviewer.model)}`,
    `  effort: ${contract.reviewer.effort}`,
    ...(contract.planning ? [
      'planning:',
      ...Object.entries(planningConfigFields(contract.planning))
        .map(([key, value]) => `  ${key}: ${quoteYamlIfNeeded(value)}`),
      ...(contract.approvedPlan ? [`planningApproval: ${contract.approvedPlan.fingerprint}`] : [])
    ] : []),
    `updatedAt: ${contract.updatedAt || new Date().toISOString()}`,
    '---',
    '',
    `# ${contract.title || 'Untitled Relay Contract'}`,
    '',
    '## Goal',
    contract.goal.trim(),
    '',
    '## Scope',
    ...contract.scope.map((item) => `- ${item.trim()}`),
    '',
    '## Edge Cases',
    ...contract.edgeCases.map((item) => `- [${item.checked ? 'x' : ' '}] ${item.text.trim()}`),
    '',
    '## Verification',
    `- Command: \`${contract.testCommand.trim() || 'npm test'}\``,
    `- Last run: ${dashIfEmpty(contract.lastTestStatus)}`,
    '',
    '## Review Verdict',
    `- Verdict: ${contract.review.verdict}`,
    `- Summary: ${dashIfEmpty(contract.review.summary)}`,
    `- Evidence: ${dashIfEmpty(contract.review.evidence)}`,
    '',
    ...(contract.review.findings ? [
      '### Blocking Findings',
      ...contract.review.findings.flatMap(finding => [
        '', `### Finding ${finding.id}`,
        `- Summary: ${finding.summary}`, `- Evidence: ${finding.evidence}`, ...counterexampleLines(finding)
      ]),
      ...(contract.review.resolvedFindings ?? []).flatMap(item => ['', `### Resolved ${item.id}`, `- Evidence: ${item.evidence}`])
    ] : ['### Counterexample', ...counterexampleLines(contract.review.counterexample)]),
    '',
    '## Handoff Log',
    ...(contract.handoffLog.length > 0
      ? contract.handoffLog.map((entry) => `- ${entry.trim()}`)
      : ['- Contract initialized.'])
  ]

  if (contract.planning && contract.approvedPlan) {
    const { fingerprint, text } = contract.approvedPlan
    lines.push('', '## Approved Plan', `<!-- relay-plan:${fingerprint} -->`,
      ...text.split('\n').map((line) => `> ${line}`))
  }

  for (const extra of contract.extraSections) {
    if (!extra.heading.trim()) continue
    lines.push('', `## ${extra.heading.trim()}`, extra.body.trim())
  }

  lines.push('')
  return lines.join(lineEnding)
}

/**
 * Converts a plain `.md` document (like `PLAN.md`) into a Relay Contract when explicitly
 * requested by the user, preserving original markdown content without data loss.
 */
export function initializeRelayFromMarkdown(
  rawMarkdown: string,
  fallbackTitle = 'Relay Contract'
): RelayContract {
  const normalized = sanitizeMultilineOutput(rawMarkdown, 40_000).trim()
  const h1Match = normalized.match(/^#\s+(.+?)\s*$/m)
  const title = sanitizeUntrustedText(h1Match?.[1] ?? fallbackTitle, 120) || fallbackTitle
  const slug = validateRelayId(title, 'relay-contract-1')
  const withoutTitle = normalized.replace(/^#\s+.+?\n+/, '').trim()

  return createDefaultRelayContract({
    id: slug,
    title,
    goal: withoutTitle ? withoutTitle.slice(0, 1200) : DEFAULT_GOAL_PLACEHOLDER,
    extraSections:
      withoutTitle.length > 1200
        ? [{ heading: 'Original Notes', body: withoutTitle }]
        : [],
    handoffLog: [`${new Date().toISOString()} [plan] Initialized from existing Markdown.`]
  })
}

/**
 * Validates that a contract satisfies the minimum Plan gate before Implement can start:
 * a concrete Goal and at least 1 real Edge Case that tests must catch.
 */
export function validateContractForImplement(contract: RelayContract): {
  ok: boolean
  errors: string[]
} {
  const errors: string[] = []
  const goalTrimmed = contract.goal.trim()
  if (!goalTrimmed || goalTrimmed === DEFAULT_GOAL_PLACEHOLDER) {
    errors.push('Goal must describe the change objective before running Implement.')
  }

  const realEdgeCases = contract.edgeCases.filter(
    (item) => item.text.trim().length > 0 && item.text.trim() !== DEFAULT_EDGE_CASE_PLACEHOLDER
  )
  if (realEdgeCases.length === 0) {
    errors.push('Add at least 1 plausible Edge Case that tests must catch before running Implement.')
  }

  return { ok: errors.length === 0, errors }
}

/**
 * Converts a Reviewer counterexample into an explicit regression Edge Case and transitions
 * the contract into the Fix round (enforcing `maxFixRounds`).
 */
export function convertCounterexampleToEdgeCase(contract: RelayContract): RelayContract {
  const open = openReviewFindings(contract.review)
  if (!open.length || contract.review.verdict !== 'FAIL') {
    throw new Error('No structured counterexample is available to convert.')
  }
  if (contract.fixRound >= contract.maxFixRounds) {
    throw new Error(
      `Fix round limit reached (${contract.fixRound}/${contract.maxFixRounds}). Resolve via Human Gate.`
    )
  }

  const nextRound = contract.fixRound + 1
  const edgeCases = [...contract.edgeCases]
  const findings = open.map(finding => {
    const hint = finding.fileHint ? ` (${finding.fileHint})` : ''
    const example = `input=${finding.input || 'n/a'} | expected=${finding.expected || 'n/a'} | actual=${finding.actual || 'n/a'}`
    const label = contract.review.findings ? ` ${finding.id}` : ''
    const target = `${label}${hint}: ${example}`
    if (!edgeCases.some(item => item.text.startsWith('Regression [Fix ') && item.text.endsWith(']' + target))) {
      edgeCases.push({ text: `Regression [Fix ${nextRound}/${contract.maxFixRounds}]${target}`, checked: false })
    }
    return { ...finding, convertedToTest: true }
  })

  return {
    ...contract,
    phase: 'fix',
    fixRound: nextRound,
    updatedAt: new Date().toISOString(),
    edgeCases,
    review: {
      ...contract.review,
      counterexample: counterexampleOf(findings[0]!),
      ...(contract.review.findings ? { findings } : {})
    },
    handoffLog: [
      ...contract.handoffLog,
      `${new Date().toISOString()} [fix ${nextRound}/${contract.maxFixRounds}] Added regression test targets for ${findings.length} blocking finding(s).`
    ]
  }
}

/**
 * Section-aware 3-way merge for `orca.document.session({ merge })`.
 * Keeps non-conflicting edits from outside disk writes (e.g. worker writing Review Verdict or
 * Handoff Log) alongside user edits in Goal / Scope / Edge Cases.
 */
export function mergeRelayDocuments(baseRaw: string, outsideRaw: string, mineRaw: string): string {
  const base = parseRelayMarkdown(baseRaw)
  const outside = parseRelayMarkdown(outsideRaw)
  const mine = parseRelayMarkdown(mineRaw)

  if (!base.isRelayContract || !outside.isRelayContract || !mine.isRelayContract) {
    return outsideRaw
  }

  const b = base.contract!
  const o = outside.contract!
  const m = mine.contract!

  const pickScalar = <T>(baseVal: T, outsideVal: T, mineVal: T): T =>
    mineVal !== baseVal ? mineVal : outsideVal

  const pickJson = <T>(baseVal: T, outsideVal: T, mineVal: T): T => {
    const baseStr = JSON.stringify(baseVal)
    const outsideStr = JSON.stringify(outsideVal)
    const mineStr = JSON.stringify(mineVal)
    if (outsideStr !== baseStr && mineStr === baseStr) return outsideVal
    if (mineStr !== baseStr && outsideStr === baseStr) return mineVal
    // If both changed handoffLog, concatenate unique entries cleanly
    if (Array.isArray(baseVal) && Array.isArray(outsideVal) && Array.isArray(mineVal)) {
      const mergedArr = [...outsideVal]
      for (const entry of mineVal) {
        const s = JSON.stringify(entry)
        if (!mergedArr.some((x) => JSON.stringify(x) === s)) {
          mergedArr.push(entry)
        }
      }
      return mergedArr as unknown as T
    }
    return mineStr !== baseStr ? mineVal : outsideVal
  }

  const planning = pickJson(b.planning, o.planning, m.planning)
  const approvedPlan = pickJson(b.approvedPlan, o.approvedPlan, m.approvedPlan)
  const merged: RelayContract = {
    relayVersion: 1,
    id: pickScalar(b.id, o.id, m.id),
    title: pickScalar(b.title, o.title, m.title),
    phase: o.phase !== b.phase ? o.phase : m.phase,
    fixRound: Math.max(o.fixRound, m.fixRound),
    maxFixRounds: pickScalar(b.maxFixRounds, o.maxFixRounds, m.maxFixRounds),
    implementMode: pickScalar(b.implementMode, o.implementMode, m.implementMode),
    reviewMode: pickScalar(b.reviewMode, o.reviewMode, m.reviewMode),
    ...(pickScalar(Boolean(b.autoReview), Boolean(o.autoReview), Boolean(m.autoReview))
      ? { autoReview: true }
      : {}),
    testCommand: pickScalar(b.testCommand, o.testCommand, m.testCommand),
    ...(pickScalar(b.focusedTestCommand, o.focusedTestCommand, m.focusedTestCommand)
      ? { focusedTestCommand: pickScalar(b.focusedTestCommand, o.focusedTestCommand, m.focusedTestCommand) } : {}),
    lastTestStatus: o.lastTestStatus !== b.lastTestStatus ? o.lastTestStatus : m.lastTestStatus,
    implementer: pickJson(b.implementer, o.implementer, m.implementer),
    reviewer: pickJson(b.reviewer, o.reviewer, m.reviewer),
    updatedAt: new Date().toISOString(),
    goal: pickScalar(b.goal, o.goal, m.goal),
    scope: pickJson(b.scope, o.scope, m.scope),
    edgeCases: pickJson(b.edgeCases, o.edgeCases, m.edgeCases),
    review:
      JSON.stringify(o.review) !== JSON.stringify(b.review) ? o.review : m.review,
    handoffLog: pickJson(b.handoffLog, o.handoffLog, m.handoffLog),
    extraSections: pickJson(b.extraSections, o.extraSections, m.extraSections),
    ...(planning ? { planning } : {}),
    ...(approvedPlan ? { approvedPlan } : {})
  }

  return serializeRelayMarkdown(merged, outside.lineEnding)
}

/**
 * Extracts explicit relative paths/directories from `## Scope` lines and flags changed repo
 * files that fall outside those declared paths. Returns `[]` when scope contains only prose.
 */
export function detectScopeDrift(
  changedFiles: readonly string[],
  scopeEntries: readonly string[]
): string[] {
  const allowedTargets: string[] = []
  for (const rawLine of scopeEntries) {
    const line = rawLine.trim()
    if (!line || /^(?:out of scope|non-goals?|exclude)\s*[:—-]/i.test(line)) {
      continue
    }
    const matches = line.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+/g) ?? []
    for (const token of matches) {
      const cleaned = token.replace(/^\.\//, '').replace(/[.,:;)`'"]+$/, '')
      if (cleaned) allowedTargets.push(cleaned)
    }
    // Also match standalone filenames like `package.json` or `duration.mjs`
    const fileMatches =
      line.match(/\b[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|php|py|go|rs|json|html|css|md)\b/g) ?? []
    for (const f of fileMatches) {
      if (!allowedTargets.includes(f)) allowedTargets.push(f)
    }
  }

  if (allowedTargets.length === 0) return []

  const drift: string[] = []
  for (const rawFile of changedFiles) {
    const file = rawFile.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!file || file.startsWith('.orca/') || file.toLowerCase().endsWith('.relay.md')) {
      continue
    }
    const inScope = allowedTargets.some((target) => {
      if (target.endsWith('/')) return file.startsWith(target)
      if (file === target || file.startsWith(`${target}/`)) return true
      // Handle glob-like suffix (`src/auth/*`) or filename mention
      if (target.includes('*')) {
        const prefix = target.slice(0, target.indexOf('*'))
        return file.startsWith(prefix)
      }
      return !target.includes('/') && pathBasename(file) === target
    })
    if (!inScope) drift.push(file)
  }
  return drift
}

function pathBasename(p: string): string {
  const idx = p.lastIndexOf('/')
  return idx >= 0 ? p.slice(idx + 1) : p
}

/**
 * Generates a concise commit message summary from a passed/accepted Relay Contract.
 */
export function buildSuggestedCommitMessage(contract: RelayContract): string {
  const title = contract.title.trim() || contract.id
  const subject = /^(?:feat|fix|refactor|chore|docs|test|perf)\b/i.test(title)
    ? title
    : contract.fixRound > 0
      ? `fix: ${title}`
      : `feat: ${title}`
  const parts = [subject.slice(0, 88)]
  if (contract.goal.trim() && contract.goal.trim() !== DEFAULT_GOAL_PLACEHOLDER) {
    parts.push('', contract.goal.trim())
  }
  const meta: string[] = []
  if (contract.lastTestStatus && contract.lastTestStatus !== 'not run') {
    meta.push(`Tests: ${contract.lastTestStatus}`)
  }
  if (contract.review.verdict === 'PASS' && contract.review.summary.trim()) {
    meta.push(`Review (${contract.reviewer.model || contract.reviewer.harness}): PASS — ${contract.review.summary.trim()}`)
  }
  if (meta.length > 0) {
    parts.push('', ...meta)
  }
  return parts.join('\n')
}
