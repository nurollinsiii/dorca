import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RelayContract, ReviewVerdict } from './relay-format'
import { counterexampleOf, describeReviewFinding, openReviewFindings, parseFindingReport, reviewField } from './review-findings'
import { PLANNING_HARNESSES, PLANNING_OUTPUT_SCHEMA, type PlanningHarness } from './planning'
import {
  extractModelEffortSuffix,
  hasUnsafeTemplateShellMeta,
  sanitizeMultilineOutput,
  sanitizeUntrustedText,
  tokenizeCommandLine,
  validateEffortLevel,
  validateHarnessId,
  validateModelId,
  type EffortLevel,
  type HarnessId
} from './security'

export type RelayTurnRole = 'implement' | 'review' | 'fix' | 'plan'

export interface ModelOption {
  id: string
  label: string
}

export interface HarnessInfo {
  id: HarnessId
  label: string
  installed: boolean
  executablePath: string | null
  supportsLaunchModelFlag: boolean
  supportsEffortFlag: boolean
  supportsHeadlessJson: boolean
}

export interface ResolvedExecutable {
  command: string
  prefixArgs: string[]
  rawPath: string
}

export const REVIEW_VERDICT_MARKER_START = '<<<AGENT_RELAY_VERDICT_JSON'
export const REVIEW_VERDICT_MARKER_END = '>>>'

export const REVIEW_VERDICT_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
    summary: { type: 'string' },
    evidence: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          id: { type: 'string' }, summary: { type: 'string' }, evidence: { type: 'string' },
          input: { type: 'string' }, expected: { type: 'string' }, actual: { type: 'string' }, fileHint: { type: 'string' }
        },
        required: ['id', 'summary', 'evidence', 'input', 'expected', 'actual', 'fileHint']
      }
    },
    resolvedFindings: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string' }, evidence: { type: 'string' } }, required: ['id', 'evidence']
      }
    }
  },
  required: ['verdict', 'summary', 'evidence', 'findings', 'resolvedFindings']
})

const HARNESS_META: Record<
  HarnessId,
  {
    label: string
    binaries: string[]
    supportsLaunchModelFlag: boolean
    supportsEffortFlag: boolean
    supportsHeadlessJson: boolean
  }
> = {
  antigravity: {
    label: 'Antigravity (agy)',
    binaries: ['agy'],
    supportsLaunchModelFlag: true,
    supportsEffortFlag: true,
    supportsHeadlessJson: true
  },
  claude: {
    label: 'Claude Code',
    binaries: ['claude'],
    supportsLaunchModelFlag: true,
    supportsEffortFlag: true,
    supportsHeadlessJson: true
  },
  codex: {
    label: 'Codex',
    binaries: ['codex'],
    supportsLaunchModelFlag: true,
    supportsEffortFlag: true,
    supportsHeadlessJson: true
  },
  gemini: {
    label: 'Gemini CLI',
    binaries: ['gemini'],
    // Orca's gemini launch catalog does not advertise supportsWorkerLaunchPreferences;
    // our worker injects -m and --approval-mode via agent.launch.before when needed.
    supportsLaunchModelFlag: false,
    supportsEffortFlag: false,
    supportsHeadlessJson: true
  },
  cursor: {
    label: 'Cursor CLI',
    binaries: ['cursor-agent', 'cursor'],
    supportsLaunchModelFlag: true,
    supportsEffortFlag: false,
    supportsHeadlessJson: true
  },
  opencode: {
    label: 'OpenCode',
    binaries: ['opencode', 'opencode2'],
    supportsLaunchModelFlag: true,
    supportsEffortFlag: false,
    supportsHeadlessJson: true
  },
  openrouter: {
    label: 'OpenRouter',
    binaries: [],
    supportsLaunchModelFlag: false,
    supportsEffortFlag: false,
    supportsHeadlessJson: true
  },
  custom: {
    label: 'Custom CLI',
    binaries: [],
    supportsLaunchModelFlag: false,
    supportsEffortFlag: false,
    supportsHeadlessJson: true
  }
}

export const CURATED_MODELS_BY_HARNESS: Record<HarnessId, ModelOption[]> = {
  antigravity: [
    { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
    { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
    { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
    { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' }
  ],
  gemini: [
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { id: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' },
    { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' }
  ],
  claude: [
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    { id: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
    { id: 'claude-fable-5', label: 'Claude Fable 5' },
    { id: 'claude-opus-5', label: 'Claude Opus 5' },
    { id: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
    { id: 'claude-opus-4-8', label: 'Claude Opus 4.8' },
    { id: 'claude-opus-4-7', label: 'Claude Opus 4.7' },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
    { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
    { id: 'fable', label: 'Claude Fable (alias)' },
    { id: 'opus', label: 'Claude Opus (alias)' },
    { id: 'sonnet', label: 'Claude Sonnet (alias)' },
    { id: 'haiku', label: 'Claude Haiku (alias)' }
  ],
  // Codex model availability depends on the account and provider in the launch environment.
  codex: [],
  cursor: [
    { id: 'auto', label: 'Auto' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: 'claude-opus-4-8', label: 'Claude Opus 4.8' }
  ],
  opencode: [],
  openrouter: [],
  custom: []
}

/**
 * Builds a complete environment for child CLI processes inside Orca's stripped `trusted-worker`
 * runtime, restoring `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, and common tool paths.
 */
export function buildCliEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  let homeDir = ''
  try {
    homeDir = os.homedir() || env.USERPROFILE || env.HOME || ''
  } catch {
    homeDir = env.USERPROFILE || env.HOME || ''
  }

  if (homeDir) {
    if (!env.HOME) env.HOME = homeDir
    if (process.platform === 'win32') {
      if (!env.USERPROFILE) env.USERPROFILE = homeDir
      if (!env.APPDATA) env.APPDATA = path.join(homeDir, 'AppData', 'Roaming')
      if (!env.LOCALAPPDATA) env.LOCALAPPDATA = path.join(homeDir, 'AppData', 'Local')
    }
  }

  if (process.platform === 'win32') {
    const extraDirs = [
      'C:\\Program Files\\Git\\cmd',
      'C:\\Program Files\\nodejs',
      homeDir ? path.join(homeDir, 'AppData', 'Local', 'agy', 'bin') : '',
      homeDir ? path.join(homeDir, 'AppData', 'Roaming', 'npm') : '',
      homeDir ? path.join(homeDir, 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin') : ''
    ].filter(Boolean)

    let currentPath = env.PATH || env.Path || ''
    for (const dir of extraDirs) {
      if (existsSync(dir) && !currentPath.toLowerCase().includes(dir.toLowerCase())) {
        currentPath = currentPath ? `${currentPath};${dir}` : dir
      }
    }
    if (currentPath) {
      env.PATH = currentPath
      env.Path = currentPath
    }
  }

  return env
}

/**
 * Resolves an npm `.cmd` shim on Windows into `[node.exe, script.js]` so `execFile` never
 * needs `shell: true` or trips over `.ps1` ExecutionPolicy restrictions.
 */
export function resolveWindowsCmdShim(
  cmdPath: string,
  env: NodeJS.ProcessEnv = buildCliEnv()
): ResolvedExecutable | null {
  try {
    const content = readFileSync(cmdPath, 'utf8')
    const cmdDir = path.dirname(cmdPath)
    // Match both standard npm bin shims (`"%dp0%\...\cli.js"`) and Node's npm.cmd / npx.cmd
    // (`SET "NPM_CLI_JS=%~dp0\node_modules\npm\bin\npm-cli.js"`).
    const match =
      content.match(/"%dp0%\\([^"]+\.(?:c?m?js))"/i) ??
      content.match(/SET\s+"(?:NPM|NPX)_CLI_JS=%~dp0\\([^"\r\n]+\.(?:c?m?js))"/i)
    if (match && match[1]) {
      const targetScript = path.resolve(cmdDir, match[1].replace(/\\/g, path.sep))
      if (existsSync(targetScript)) {
        const bundledNode = path.join(cmdDir, 'node.exe')
        const nodeCmd = existsSync(bundledNode)
          ? bundledNode
          : resolveBinaryDirect('node', env)?.command ?? 'node'
        return {
          command: nodeCmd,
          prefixArgs: [targetScript],
          rawPath: cmdPath
        }
      }
    }
  } catch {
    // Ignore unreadable shim
  }
  return null
}

function resolveBinaryDirect(
  commandName: string,
  env: NodeJS.ProcessEnv = process.env
): ResolvedExecutable | null {
  const pathEnv = env.PATH || env.Path || ''
  if (!pathEnv) return null
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const isWin = process.platform === 'win32'
  const suffixes = isWin ? ['.exe', '.cmd', '.bat', '.ps1', ''] : ['']

  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = path.join(dir, `${commandName}${suffix}`)
      if (!existsSync(candidate)) continue
      if (isWin && suffix === '.cmd') {
        const shim = resolveWindowsCmdShim(candidate, env)
        if (shim) return shim
        // Fall through to report raw `.cmd` path (callers can handle or prefer `.exe`)
        return { command: candidate, prefixArgs: [], rawPath: candidate }
      }
      if (isWin && suffix === '.ps1') {
        // Avoid invoking .ps1 directly with CreateProcess; try paired .cmd shim first
        const pairedCmd = path.join(dir, `${commandName}.cmd`)
        if (existsSync(pairedCmd)) {
          const shim = resolveWindowsCmdShim(pairedCmd, env)
          if (shim) return shim
        }
        continue
      }
      return { command: candidate, prefixArgs: [], rawPath: candidate }
    }
  }
  return null
}

/**
 * Resolves an executable on PATH, handling Windows `.exe` and npm `.cmd`/`.ps1` wrappers cleanly.
 */
export function resolveExecutableOnPath(
  commandName: string,
  env: NodeJS.ProcessEnv = buildCliEnv()
): ResolvedExecutable | null {
  return resolveBinaryDirect(commandName, env)
}

/**
 * Detects which supported agent harnesses are currently installed on this machine.
 */
export function detectInstalledHarnesses(env: NodeJS.ProcessEnv = buildCliEnv(),
  workspaceExecutables: Partial<Record<HarnessId, ResolvedExecutable | undefined>> = {}): HarnessInfo[] {
  const order: HarnessId[] = [
    'antigravity',
    'gemini',
    'claude',
    'codex',
    'cursor',
    'opencode',
    'openrouter',
    'custom'
  ]
  return order.map((id) => {
    const meta = HARNESS_META[id]
    const resolved = resolveHarnessExecutable(id, env, workspaceExecutables[id])
    return {
      id,
      label: meta.label,
      installed: id === 'openrouter' || id === 'custom' || Boolean(resolved),
      executablePath: resolved?.rawPath ?? null,
      supportsLaunchModelFlag: meta.supportsLaunchModelFlag,
      supportsEffortFlag: meta.supportsEffortFlag,
      supportsHeadlessJson: meta.supportsHeadlessJson
    }
  })
}

function resolveHarnessExecutable(id: HarnessId, env: NodeJS.ProcessEnv, workspaceExecutable?: ResolvedExecutable): ResolvedExecutable | null {
  if (workspaceExecutable) return workspaceExecutable
  for (const binary of HARNESS_META[id].binaries) {
    const resolved = resolveExecutableOnPath(binary, env)
    if (resolved) return resolved
  }
  return null
}

/**
 * Parses `agy models` stdout (`slug\tDisplay Name`) into sorted unique ModelOptions.
 */
export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const out: ModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Fetching ')) continue
    const tabIdx = line.indexOf('\t')
    const idRaw = tabIdx >= 0 ? line.slice(0, tabIdx) : line.split(/\s+/)[0] ?? ''
    const labelRaw = tabIdx >= 0 ? line.slice(tabIdx + 1) : idRaw
    const id = validateModelId(idRaw)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      label: sanitizeUntrustedText(labelRaw, 80) || id
    })
  }
  return out
}

export type AgyModelsRunner = (
  exe: ResolvedExecutable,
  signal?: AbortSignal
) => Promise<string | null>

let customAgyModelsRunnerForTests: AgyModelsRunner | null = null

export function setAgyModelsRunnerForTests(runner: AgyModelsRunner | null): void {
  customAgyModelsRunnerForTests = runner
}

/**
 * Uses the local catalogs for Codex and Antigravity and curated options for other CLI harnesses.
 */
export async function discoverModelsForHarness(
  harness: HarnessId,
  signal?: AbortSignal,
  env: NodeJS.ProcessEnv = buildCliEnv(),
  agy?: ResolvedExecutable
): Promise<ModelOption[]> {
  if (harness === 'codex') {
    const home = env.HOME || env.USERPROFILE
    const codexHome = env.CODEX_HOME || (home ? path.join(home, '.codex') : '')
    if (!path.isAbsolute(codexHome)) return []
    try {
      const catalog = JSON.parse(readFileSync(path.join(codexHome, 'models_cache.json'), 'utf8')) as {
        models?: { slug?: unknown; display_name?: unknown; visibility?: unknown }[]
      } | null
      if (!Array.isArray(catalog?.models)) return []
      const models = new Map<string, ModelOption>()
      for (const model of catalog.models) {
        if (!model || (model.visibility !== undefined && model.visibility !== 'list')) continue
        const id = validateModelId(model.slug, harness)
        if (!id || models.has(id)) continue
        const label = typeof model.display_name === 'string' ? sanitizeUntrustedText(model.display_name, 80) : ''
        models.set(id, { id, label: label || id })
      }
      return [...models.values()]
    } catch {
      return []
    }
  }
  if (harness === 'antigravity') {
    const exe = resolveHarnessExecutable('antigravity', env, agy)
    if (customAgyModelsRunnerForTests) {
      const out = await customAgyModelsRunnerForTests(
        exe ?? { command: 'agy', prefixArgs: [], rawPath: 'agy' },
        signal
      )
      if (out) {
        const parsed = parseAgyModelsOutput(out)
        if (parsed.length > 0) return parsed
      }
    } else if (exe && !process.env.NODE_TEST_CONTEXT) {
      const stdout = await new Promise<string | null>((resolve) => {
        execFile(
          exe.command,
          [...exe.prefixArgs, 'models'],
          {
            env,
            timeout: 8000,
            maxBuffer: 1024 * 1024,
            signal,
            windowsHide: true
          },
          (err, outText) => {
            if (err && !outText) {
              resolve(null)
              return
            }
            resolve(outText)
          }
        )
      })
      if (stdout) {
        const parsed = parseAgyModelsOutput(stdout)
        if (parsed.length > 0) return parsed
      }
    }
  }

  return [...(CURATED_MODELS_BY_HARNESS[harness] ?? [])]
}

export interface TurnPromptBuildOptions {
  role: RelayTurnRole
  contract: RelayContract
  contractRelativePath: string
  gitDiff?: string
  scopeDriftFiles?: readonly string[]
  testCommand?: string
  testKind?: 'focused' | 'full'
  testExitCode?: number | null
  testOutput?: string
}

/**
 * Generates the concise turn handoff file written to `.orca/relay/<id>.turn.md`.
 * Keeps long context (git diff, tests, contract) on disk so Windows CLI invocation only passes
 * a short, quote-free pointer argument.
 */
export function buildTurnPromptFileContent(options: TurnPromptBuildOptions): string {
  const { contract, role } = options
  const scopeList =
    contract.scope.length > 0
      ? contract.scope.map((s) => `- ${s}`).join('\n')
      : '- (none specified)'
  const edgeCaseList =
    contract.edgeCases.length > 0
      ? contract.edgeCases.map((e) => `- [${e.checked ? 'x' : ' '}] ${e.text}`).join('\n')
      : '- (none specified)'
  const approvedPlan = contract.approvedPlan
    ? ['', '## Human-approved implementation plan',
        'Use this plan within the contract scope. Surface deviations and unresolved decisions to the human.',
        contract.approvedPlan.text]
    : []

  const openFindings = openReviewFindings(contract.review)
  if (role === 'review') {
    const diffText = sanitizeMultilineOutput(options.gitDiff || '(no git diff)', 14_000)
    const testResultSummary =
      options.testExitCode === undefined && !options.testOutput
        ? 'Tests were not executed.'
        : `Exit code: ${options.testExitCode ?? 'unavailable'}\n\n${sanitizeMultilineOutput(options.testOutput || '(no output)', 16_000)}`

    const scopeDriftBlock =
      options.scopeDriftFiles && options.scopeDriftFiles.length > 0
        ? [
            '',
            `## Scope Drift Warning`,
            `These changed files appear outside the declared \`## Scope\`:`,
            ...options.scopeDriftFiles.map((f) => `- \`${f}\``),
            `- Verify whether these edits are strictly required or violate Scope.`
          ]
        : []

    return [
      `# Agent Relay — Read-Only Review Turn`,
      `Contract: \`${options.contractRelativePath}\` (${contract.id})`,
      '',
      `## Strict Rules`,
      `- You are the **Read-Only Reviewer** in a clean session.`,
      `- **NEVER edit, create, or delete files.** Do not modify git state.`,
      `- Use the supplied test results. Inspect relevant source and tests with read-only tools when available.`,
      '- Report every independent blocking issue in findings. Each needs a stable ID (letters, digits, dashes or underscores), its evidence, and a reproducible counterexample. Reuse the prior ID for another instance of the same issue.',
      '- For each previously open ID, report the still-open finding or put its ID and concrete verification evidence in resolvedFindings. PASS requires no open findings.',
      ...(openFindings.length ? ['', '## Previously open findings to verify', ...openFindings.map(describeReviewFinding)] : []),
      '',
      '## Code review checks',
      '- Trace the actual changes from the normal entry point through affected callers and data. Compare behavior to the approved plan and check what existing users or callers depend on.',
      '- Verify the change stays within the approved scope and reuses existing behavior where appropriate. Flag unnecessary abstraction, duplication, or extra runtime work when it creates a material problem. Cite the affected path and a simpler way to meet the requirement.',
      '- Match each important edge case to test coverage and check the actual test result. State any material gaps in the evidence, including code or tests you could not inspect.',
      '',
      `## Contract`,
      `- Title: ${contract.title}`,
      `- Goal: ${contract.goal}`,
      `- Scope:\n${scopeList}`,
      `- Edge Cases:\n${edgeCaseList}`,
      ...approvedPlan,
      ...scopeDriftBlock,
      '',
      `## Git Diff`,
      '```diff',
      diffText,
      '```',
      '',
      `## Real Test Result (\`${options.testCommand || contract.testCommand || 'n/a'}\`)`,
      '```text',
      ...(options.testKind ? [`Coverage: ${options.testKind} test run.`] : []),
      testResultSummary,
      '```',
      '',
      `## Required Output Format`,
      `Return ONLY valid JSON matching this schema (wrap in \`${REVIEW_VERDICT_MARKER_START}\` ... \`${REVIEW_VERDICT_MARKER_END}\` if in an interactive terminal):`,
      REVIEW_VERDICT_MARKER_START,
      JSON.stringify(
        {
          verdict: 'PASS | FAIL',
          summary: 'Concise 1-2 sentence explanation',
          evidence: 'Relevant files or symbols inspected, verification results, and any material gaps',
          findings: [{
            id: 'stable-issue-id', summary: 'Blocking behavior', evidence: 'Relevant observation or failed test',
            input: 'Concrete input', expected: 'Expected behavior', actual: 'Observed behavior', fileHint: 'path:line'
          }],
          resolvedFindings: []
        },
        null,
        2
      ),
      REVIEW_VERDICT_MARKER_END,
      ''
    ].join('\n')
  }

  const fixBlock = role === 'fix' ? [
    '', `## Blocking findings to fix (Round ${contract.fixRound}/${contract.maxFixRounds})`,
    ...openFindings.map(describeReviewFinding),
    'Add or update a regression test for each open ID. Implement the shared rule where cases have the same cause. Report the test exercised for each ID.',
    ...(contract.fixRound > 1 ? ['A previous fix was insufficient. Revisit the underlying rule and cover its boundaries, including earlier counterexamples.'] : [])
  ] : []

  return [
    `# Agent Relay — ${role === 'fix' ? `Fix Round (${contract.fixRound}/${contract.maxFixRounds})` : 'Implement'} Turn`,
    `Contract: \`${options.contractRelativePath}\` (${contract.id})`,
    '',
    `## Rules`,
    `- Work cleanly within the Scope below. Do not broaden scope unnecessarily.`,
    '- Follow the approved plan through the existing entry points and reuse the code identified in the plan. Report any material change to the approach or scope before expanding it.',
    `- Ensure tests cover all Edge Cases listed below.`,
    '- Leave project test execution to Dorca’s approved verification runner. Do not run project tests directly.',
    '',
    `## Goal`,
    contract.goal,
    '',
    `## Scope`,
    scopeList,
    '',
    `## Edge Cases`,
    edgeCaseList,
    ...approvedPlan,
    ...fixBlock,
    ...(role === 'fix' && options.testOutput ? [
      '', `## Previous verification (${options.testKind ?? 'full'} · ${options.testCommand})`,
      `Exit code: ${options.testExitCode ?? 'unknown'}`,
      '```text', sanitizeMultilineOutput(options.testOutput, 16_000), '```'
    ] : []),
    ''
  ].join('\n')
}

export interface HeadlessInvocation {
  executable: ResolvedExecutable
  args: string[]
  stdinText?: string
  displayCommand: string
}

/**
 * Builds a safe `execFile` invocation for Headless JSON execution of any supported harness.
 */
export function buildHeadlessInvocation(options: {
  harness: HarnessId
  model: string
  effort: EffortLevel
  role: RelayTurnRole
  turnFileRelPath: string
  outputSchemaPath?: string
  customCommandTemplate?: string
  env?: NodeJS.ProcessEnv
  workspaceExecutable?: ResolvedExecutable
}): HeadlessInvocation | { error: string } {
  const env = options.env ?? buildCliEnv()
  const harness = validateHarnessId(options.harness)
  const model = validateModelId(options.model)
  const effort = validateEffortLevel(options.effort, 'default')
  const isReview = options.role === 'review'
  const isPlanning = options.role === 'plan'
  const readOnly = isReview || isPlanning
  const schema = isPlanning ? PLANNING_OUTPUT_SCHEMA : REVIEW_VERDICT_JSON_SCHEMA
  const shortPrompt = `Read ${options.turnFileRelPath} and follow all instructions strictly.`

  if (isPlanning && !PLANNING_HARNESSES.includes(harness as PlanningHarness)) {
    return { error: 'This harness does not support Relay planning.' }
  }
  if (harness === 'openrouter') return { error: 'OpenRouter runs through the headless API.' }
  if (harness === 'custom') {
    const rawTpl = (options.customCommandTemplate ?? '').trim()
    if (!rawTpl) {
      return {
        error: 'Custom CLI selected, but "Custom CLI Command Template" setting is empty.'
      }
    }
    if (hasUnsafeTemplateShellMeta(rawTpl)) {
      return {
        error: 'Custom CLI Command Template contains disallowed shell operators or redirections.'
      }
    }
    const tokenized = tokenizeCommandLine(rawTpl)
    if (!tokenized.ok) {
      return { error: `Invalid Custom CLI Command Template: ${tokenized.error}` }
    }
    const resolvedTokens = tokenized.tokens
      .map((tok) =>
        tok
          .replace(/\{promptFile\}/g, options.turnFileRelPath)
          .replace(/\{model\}/g, model || 'default')
          .replace(/\{effort\}/g, effort)
          .replace(/\{mode\}/g, isReview ? 'plan' : 'edit')
      )
      .filter(Boolean)
    const bin = resolvedTokens[0]
    if (!bin) return { error: 'Invalid Custom CLI Command Template.' }
    const exe = resolveExecutableOnPath(bin, env) ?? {
      command: bin,
      prefixArgs: [],
      rawPath: bin
    }
    return {
      executable: exe,
      args: [...exe.prefixArgs, ...resolvedTokens.slice(1)],
      displayCommand: [bin, ...resolvedTokens.slice(1)].join(' ')
    }
  }

  const meta = HARNESS_META[harness]
  const exe = resolveHarnessExecutable(harness, env, options.workspaceExecutable)
  if (!exe) {
    return { error: `${meta.label} CLI was not found on PATH.` }
  }

  const args = [...exe.prefixArgs]
  if (harness === 'antigravity') {
    args.push('-p', shortPrompt, '--mode', readOnly ? 'plan' : 'accept-edits')
    if (readOnly) {
      args.push('--sandbox', '--output-format', 'json', '--json-schema', schema)
    } else {
      args.push('--output-format', 'json')
    }
    if (isPlanning) args.push('--disable-slash-commands')
    if (model) args.push('--model', model)
    // Antigravity model IDs often encode effort directly (`*-low`, `*-high`); passing a
    // mismatched `--effort` causes `agy` to reject the model selection.
    if (effort !== 'default' && !extractModelEffortSuffix(model)) {
      args.push('--effort', effort)
    }
  } else if (harness === 'gemini') {
    args.push(
      '-p',
      shortPrompt,
      '--approval-mode',
      isReview ? 'plan' : 'auto_edit',
      '-o',
      'json'
    )
    // Gemini CLI's `-s` requires Docker/Podman unless GEMINI_SANDBOX is explicitly configured.
    if (isReview && env.GEMINI_SANDBOX) args.push('-s')
    if (model) args.push('-m', model)
  } else if (harness === 'claude') {
    args.push('-p', shortPrompt, '--output-format', 'json')
    if (readOnly) {
      args.push('--permission-mode', 'plan', '--json-schema', schema)
    }
    if (isPlanning) {
      args.push('--safe-mode', '--strict-mcp-config', '--tools', 'Read,Grep,Glob', '--no-session-persistence')
    }
    if (model) args.push('--model', model)
    if (effort !== 'default') args.push('--effort', effort)
  } else if (harness === 'codex') {
    if (isPlanning) args.push('-a', 'never')
    args.push('exec', shortPrompt, '--json')
    if (readOnly) args.push('--sandbox', 'read-only')
    if (isPlanning) {
      args.push('--ephemeral', '-c', 'mcp_servers={}', '-c', 'web_search="disabled"')
      if (options.outputSchemaPath) args.push('--output-schema', options.outputSchemaPath)
    }
    if (model) args.push('--model', model)
    if (effort !== 'default') args.push('-c', `model_reasoning_effort=${effort}`)
  } else if (harness === 'cursor') {
    args.push('-p', shortPrompt, '--output-format', 'json')
    if (model) args.push('--model', model)
  } else if (harness === 'opencode') {
    args.push('run', shortPrompt, '--format', 'json')
    if (model) args.push('--model', model)
  }

  return {
    executable: exe,
    args,
    displayCommand: `${path.basename(exe.rawPath)} ${args.slice(exe.prefixArgs.length).join(' ')}`
  }
}

export interface InteractiveLaunchPlan {
  orcaAgentId: string
  shortPrompt: string
  cliArgs: string[]
  hookCommandFlags: string[]
}

/**
 * Builds the launch plan for an Orca Interactive Tab (`orca agent launch`), deciding which
 * flags Orca accepts directly (`--model`, `--effort`) vs which flags our `agent.launch.before`
 * hook should inject safely (`--mode plan --sandbox`, `gemini -m`, etc.).
 */
export function buildInteractiveLaunchPlan(options: {
  harness: HarnessId
  model: string
  effort: EffortLevel
  role: RelayTurnRole
  turnFileRelPath: string
  worktreeSelector: string
}): InteractiveLaunchPlan {
  const harness = validateHarnessId(options.harness)
  const meta = HARNESS_META[harness]
  const model = validateModelId(options.model)
  const effort = validateEffortLevel(options.effort, 'default')
  const isReview = options.role === 'review'

  const shortPrompt = `Read ${options.turnFileRelPath} and follow all instructions strictly.`
  if (harness === 'openrouter') throw new Error('OpenRouter runs through the headless API.')
  const orcaAgentId = harness === 'custom' ? 'antigravity' : harness

  const cliArgs = [
    'agent',
    'launch',
    '--agent',
    orcaAgentId,
    '--worktree',
    options.worktreeSelector,
    '--prompt',
    shortPrompt,
    '--focus'
  ]

  if (model && meta.supportsLaunchModelFlag) {
    cliArgs.push('--model', model)
    const omitsSuffixedEffort =
      harness === 'antigravity' && Boolean(extractModelEffortSuffix(model))
    if (effort !== 'default' && meta.supportsEffortFlag && !omitsSuffixedEffort) {
      cliArgs.push('--effort', effort)
    }
  }

  const hookCommandFlags: string[] = []
  if (harness === 'gemini') {
    if (model) {
      hookCommandFlags.push('-m', model)
    }
    if (isReview) {
      hookCommandFlags.push('--approval-mode', 'plan')
    }
  } else if (harness === 'antigravity' && isReview) {
    hookCommandFlags.push('--mode', 'plan', '--sandbox')
  } else if (harness === 'claude' && isReview) {
    hookCommandFlags.push('--permission-mode', 'plan')
  } else if (harness === 'codex') {
    if (isReview) hookCommandFlags.push('--sandbox', 'read-only', '-a', 'never')
    // Orca requires a model with --effort. Codex can override effort on its own.
    if (!model && effort !== 'default') {
      hookCommandFlags.push('-c', `model_reasoning_effort=${effort}`)
    }
  }

  return {
    orcaAgentId,
    shortPrompt,
    cliArgs,
    hookCommandFlags
  }
}

// Orca supplies a shell-quoted command to the launch hook. Match a whole argument,
// including adjacent quoted fragments, so config values and the prompt stay verbatim.
const launchArgument = /(?:'[^']*'|"(?:[\\`][\s\S]|[^"\\`])*"|[\\`][\s\S]|[^\s'"\\`])+/g
const codexPermissionPresets = new Set([
  '--approve-for-me', '--not-so-yolo', '--full-auto', '--dangerously-bypass-approvals-and-sandbox', '--yolo'
])

export function applyInteractiveLaunchFlags(
  command: string,
  launch: { agent: string; role: RelayTurnRole; hookCommandFlags: string[] }
): string {
  if (!launch.hookCommandFlags.length) return command
  const flags = launch.hookCommandFlags
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(' ')
  if (launch.agent !== 'codex' || launch.role !== 'review') return `${command} ${flags}`

  let skipPolicyValue = false
  let endOfOptions = false
  const cleaned = command.replace(launchArgument, (raw) => {
    if (endOfOptions) return raw
    const word = raw.replace(/^(['"])(.*)\1$/s, '$2')
    if (word === '--') {
      endOfOptions = true
      return `${flags} ${raw}`
    }
    if (skipPolicyValue) {
      skipPolicyValue = false
      return ''
    }
    if (['-a', '--ask-for-approval', '-s', '--sandbox'].includes(word)) {
      skipPolicyValue = true
      return ''
    }
    if (codexPermissionPresets.has(word) || /^(?:--ask-for-approval|--sandbox|-a|-s)=/.test(word)) return ''
    return raw
  })
  return endOfOptions ? cleaned : `${cleaned} ${flags}`
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // ignore
  }
  return null
}

function extractVerdictCandidateString(rawText: string): string {
  const startIdx = rawText.indexOf(REVIEW_VERDICT_MARKER_START)
  if (startIdx >= 0) {
    const afterStart = rawText.slice(startIdx + REVIEW_VERDICT_MARKER_START.length)
    const endIdx = afterStart.indexOf(REVIEW_VERDICT_MARKER_END)
    if (endIdx >= 0) {
      return afterStart.slice(0, endIdx).trim()
    }
  }
  const fenceMatch = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim()
  }
  const firstBrace = rawText.indexOf('{')
  const lastBrace = rawText.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return rawText.slice(firstBrace, lastBrace + 1)
  }
  return rawText.trim()
}

function coerceVerdictObject(obj: Record<string, unknown>): ReviewVerdict | null {
  // Handle CLI wrappers like { structured_output: {...} }, { response: "..." }, { result: "..." }
  if (typeof obj.verdict !== 'string') {
    for (const wrapperKey of ['structured_output', 'result', 'response', 'output', 'content']) {
      const inner = obj[wrapperKey]
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        const coerced = coerceVerdictObject(inner as Record<string, unknown>)
        if (coerced) return coerced
      }
      if (typeof inner === 'string' && inner.trim()) {
        const parsedInner = parseReviewVerdictOutput(inner)
        if (parsedInner) return parsedInner
      }
    }
    return null
  }

  const rawVerdict = obj.verdict.trim().toUpperCase()
  if (rawVerdict !== 'PASS' && rawVerdict !== 'FAIL') {
    return null
  }

  const summary = reviewField(String(obj.summary ?? ''), 800)
  const evidence = reviewField(String(obj.evidence ?? ''), 1200)

  if ('findings' in obj || 'resolvedFindings' in obj) {
    const report = parseFindingReport(obj.findings, obj.resolvedFindings ?? [])
    if (!report || (rawVerdict === 'PASS') !== (report.findings.length === 0)) return null
    return {
      verdict: rawVerdict,
      summary: summary || (rawVerdict === 'PASS' ? 'All checks passed.' : 'Review failed.'),
      evidence,
      counterexample: report.findings[0] ? counterexampleOf(report.findings[0]) : null,
      ...report
    }
  }

  let counterexample: ReviewVerdict['counterexample'] = null
  const rawCx =
    obj.counterexample && typeof obj.counterexample === 'object' && !Array.isArray(obj.counterexample)
      ? (obj.counterexample as Record<string, unknown>)
      : null

  if (rawCx) {
    const input = reviewField(String(rawCx.input ?? ''), 600)
    const expected = reviewField(String(rawCx.expected ?? ''), 600)
    const actual = reviewField(String(rawCx.actual ?? ''), 600)
    const fileHint = reviewField(String(rawCx.fileHint ?? ''), 200)
    if (input || expected || actual || fileHint) {
      counterexample = {
        input,
        expected,
        actual,
        fileHint,
        convertedToTest: false
      }
    }
  }

  if (rawVerdict === 'FAIL' && !counterexample) {
    counterexample = {
      input: 'See review summary',
      expected: 'All contract checks and edge cases pass',
      actual: summary || 'Reviewer rejected changes',
      fileHint: '',
      convertedToTest: false
    }
  }

  return {
    verdict: rawVerdict,
    summary: summary || (rawVerdict === 'PASS' ? 'All checks passed.' : 'Review failed.'),
    evidence,
    counterexample: rawVerdict === 'FAIL' ? counterexample : null
  }
}

/**
 * Parses headless JSON output or delimited interactive terminal output into a `ReviewVerdict`.
 */
export function parseReviewVerdictOutput(rawStdout: string): ReviewVerdict | null {
  const cleaned = sanitizeMultilineOutput(rawStdout, 120_000)
  if (!cleaned.trim()) return null

  const direct = tryParseJsonObject(cleaned.trim())
  if (direct) {
    const coerced = coerceVerdictObject(direct)
    if (coerced) return coerced
  }

  const extracted = extractVerdictCandidateString(cleaned)
  const extractedObj = tryParseJsonObject(extracted)
  if (extractedObj) {
    const coerced = coerceVerdictObject(extractedObj)
    if (coerced) return coerced
  }

  return null
}

/** Orca reads displayed terminal rows, which can wrap a single JSON string across lines. */
export function parseTerminalReviewVerdict(lines: string[]): ReviewVerdict | null {
  const text = sanitizeMultilineOutput(lines.join('\n'), 120_000)
  const rows = text.split('\n')
  const lastReply = rows.findLastIndex(row => /^\s*•\s/.test(row))
  // Codex also shows earlier commands, tool output and an input prompt in the same snapshot.
  const reply = lastReply < 0 ? text : rows.slice(lastReply).join('\n')
    .replace(/^\s*•\s+/, '').split(/^\s*›/m, 1)[0]!
  const parsed = parseReviewVerdictOutput(reply)
  if (parsed) return parsed
  const candidate = extractVerdictCandidateString(reply)
  const unwrapped = candidate.replace(/[^\S\n]*\n\s*/g, ' ')
  const obj = tryParseJsonObject(unwrapped)
  return obj ? coerceVerdictObject(obj) : null
}
