import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync, type Dirent } from 'node:fs'
import { readdir, lstat } from 'node:fs/promises'
import { getOpenRouterModels, getOpenRouterUsage, runOpenRouterTurn, type OpenRouterTurnUsage } from './openrouter'
import { readWorkspaceFile, workspaceFile } from './workspace-files'
import { describeReviewFinding, openReviewFindings, reconcileReviewFindings } from './review-findings'
import { resolveWslHarness } from './wsl-harness'
import {
  GIT_EVIDENCE_DIFF_FLAGS, GIT_EVIDENCE_NOISE_PATHS, GIT_EVIDENCE_STATUS_FLAGS,
  runIsolatedTests, runIsolatedCommand, type TestPolicy
} from './test-sandbox'
import { runLocalVerification } from './test-host'
import { hasPassingFullSuite, summarizeTestOutput } from './test-evidence'
import { appendBaselineComparison } from './test-baseline'
import os from 'node:os'
import path from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  applyInteractiveLaunchFlags,
  buildCliEnv,
  buildHeadlessInvocation,
  buildInteractiveLaunchPlan,
  buildTurnPromptFileContent,
  detectInstalledHarnesses,
  discoverModelsForHarness,
  parseReviewVerdictOutput,
  parseTerminalReviewVerdict,
  type ResolvedExecutable,
  type ModelOption,
  type RelayTurnRole
} from './harnesses'
import { OPENROUTER_SECRET } from './protocol'
import type {
  ActiveSessionInfo,
  ContractFileSummary,
  ContractOperation,
  RelayApproveVerificationInput,
  RelayApprovePlanInput,
  RelayCaptureVerdictInput,
  RelayCommandResult,
  RelayContractActionInput,
  RelayCreateContractInput,
  RelayDiscoverModelsInput,
  RelayGateDecisionInput,
  RelayPluginState,
  RelayRunPlanningInput,
  RelayUpdateContractConfigInput,
  TestRunResult,
  VerificationApproval
} from './protocol'
import {
  DEFAULT_PLANNING,
  PLANNING_OUTPUT_SCHEMA,
  PLANNING_DEFAULTS_KEY,
  REPLAN_FINDINGS_HEADING,
  canReplanWithFindings,
  getPlanningSteps,
  buildPlanningPrompt,
  formatPlanningAnswers,
  parsePlanningOutput,
  parsePlanningConfig,
  planningBrief,
  type PlanningAgent,
  type PlanningContribution,
  type PlanningQuestion,
  type PlanningProgress
} from './planning'
import {
  applyPlanningProposal,
  buildSuggestedCommitMessage,
  convertCounterexampleToEdgeCase,
  recordReviewVerdict,
  createDefaultRelayContract,
  detectScopeDrift,
  parseRelayMarkdown,
  serializeRelayMarkdown,
  validateContractForImplement,
  type RelayContract,
  type RelayPhase,
  type ReviewVerdict
} from './relay-format'
import {
  CREDENTIAL_PATH_NAMES,
  isMutatingAgentToolCall,
  parseTestCommandSpec,
  reconcileModelAndEffort,
  sanitizeMultilineOutput,
  sanitizeUntrustedText,
  supportsReadOnlyReview,
  validateEffortLevel,
  validateExecutionMode,
  validateHarnessId,
  validateMaxFixRounds,
  validateModelId,
  validateRelayId,
  validateRelativeWorkspacePath,
  type EffortLevel,
  type ExecutionMode,
  type HarnessId,
  type MaxFixRounds
} from './security'

const STORAGE_ACTIVE_CONTRACT_BY_WS = 'activeContractByWorkspace'
const STORAGE_LAST_TEST_BY_WS = 'lastTestByWorkspace'
const STORAGE_FIX_ATTEMPT_BY_WS = 'fixAttemptByWorkspace'

type PlanningRun = {
  brief: string
  initialDiskBrief: string
  contributions: PlanningContribution[]
  totalTurns: number
  feedback: string
  initialDepth?: 'focused' | 'deep'
  skipRevision?: true
  clarificationQuestions?: PlanningQuestion[]
  clarificationAnswer?: string
  currentAgent?: PlanningAgent
  currentActivity?: string
  startedAt?: number
  error?: string
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function planFingerprint(contract: RelayContract, text: string): string {
  return hashText(JSON.stringify([planningBrief(contract), text]))
}

function planningProposalToken(run: PlanningRun): string | undefined {
  const final = run.contributions.at(-1)
  if (final?.proposal && run.contributions.length === run.totalTurns) {
    return hashText(JSON.stringify([run.brief, run.totalTurns, final.notes, final.proposal]))
  }
}

function isPlanApproved(contract: RelayContract): boolean {
  return Boolean(contract.approvedPlan &&
    contract.approvedPlan.fingerprint === planFingerprint(contract, contract.approvedPlan.text))
}

function planningStorageKey(workspaceId: string, relativePath: string, contractId: string): string {
  return 'planning:' + hashText(JSON.stringify([workspaceId, relativePath, contractId]))
}

function summarizeContract(relativePath: string, contract: RelayContract): ContractFileSummary {
  return {
    id: contract.id,
    title: contract.title,
    relativePath,
    phase: contract.phase,
    fixRound: contract.fixRound,
    maxFixRounds: contract.maxFixRounds,
    updatedAt: contract.updatedAt
  }
}

type FixAttempt = {
  relativePath: string
  contractUpdatedAt: string
  round: number
  error?: string
}
const STORAGE_CUSTOM_MODELS_CACHE = 'discoveredModelsCache'

export interface ExecCommandOutput {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
  openRouterUsage?: OpenRouterTurnUsage
}

function withOpenRouterUsage(contract: RelayContract, role: RelayTurnRole, usage?: OpenRouterTurnUsage): RelayContract {
  if (!usage) return contract
  const reported = [
    usage.promptTokens === null ? null : `${usage.promptTokens} input tokens`,
    usage.completionTokens === null ? null : `${usage.completionTokens} output tokens`,
    usage.cost === null ? null : `${usage.cost} credits`
  ].filter(Boolean)
  if (reported.length === 0) return contract
  return {
    ...contract,
    handoffLog: [...contract.handoffLog, `${new Date().toISOString()} [${role}] OpenRouter reported ${reported.join(', ')}.`]
  }
}

export type ExecRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
) => Promise<ExecCommandOutput>

export type OrcaCliRunner = (
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs?: number
) => Promise<Record<string, unknown> | null>

let customExecRunnerForTests: ExecRunner | null = null
let customOrcaCliRunnerForTests: OrcaCliRunner | null = null

let testRunnerForTests: typeof runIsolatedTests | null = null

export function setTestRunnerForTests(runner: typeof runIsolatedTests | null): void {
  testRunnerForTests = runner
}

export function setExecRunnerForTests(runner: ExecRunner | null): void {
  customExecRunnerForTests = runner
}

export function setOrcaCliRunnerForTests(runner: OrcaCliRunner | null): void {
  customOrcaCliRunnerForTests = runner
}

function getSafeHomeDir(): string {
  try {
    return os.homedir() || process.env.USERPROFILE || process.env.HOME || ''
  } catch {
    return process.env.USERPROFILE || process.env.HOME || ''
  }
}

export function resolveOrcaCliExecutable(): string {
  const cliEnv = buildCliEnv()
  if (cliEnv.ORCA_CLI_COMMAND) return cliEnv.ORCA_CLI_COMMAND
  if (
    process.platform === 'darwin' &&
    existsSync('/Applications/Orca.app/Contents/Resources/bin/orca')
  ) {
    return '/Applications/Orca.app/Contents/Resources/bin/orca'
  }
  if (process.platform === 'win32') {
    const home = getSafeHomeDir()
    const localAppData = cliEnv.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '')
    const candidates = [
      localAppData ? path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '',
      cliEnv.ProgramFiles
        ? path.join(cliEnv.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe')
        : '',
      path.join(path.dirname(process.execPath), 'resources', 'bin', 'orca.exe')
    ].filter(Boolean)
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
  }
  return process.platform === 'linux' ? 'orca-ide' : 'orca'
}

class RelayCanceledError extends Error {
  constructor(message = 'Operation canceled by user.') {
    super(message)
    this.name = 'RelayCanceledError'
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new RelayCanceledError()
  }
}

function killChildProcessTree(child: ReturnType<typeof execFile> | null | undefined): void {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {})
      return
    } catch {
      // Fall back to direct child signal below
    }
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // Ignore errors for already-exited processes
  }
}

function runCommandExecFile(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ExecCommandOutput> {
  if (signal?.aborted) {
    return Promise.reject(new RelayCanceledError())
  }
  if (customExecRunnerForTests) {
    return customExecRunnerForTests(command, args, cwd, timeoutMs, signal).then((res) => {
      throwIfAborted(signal)
      return res
    })
  }
  if (process.env.NODE_TEST_CONTEXT) {
    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' })
  }
  return executeHeadlessCommand(command, args, cwd, timeoutMs, signal)
}

export const executeHeadlessCommand: ExecRunner = (command, args, cwd, timeoutMs, signal) => {
  if (signal?.aborted) return Promise.reject(new RelayCanceledError())
  const env = buildCliEnv()
  const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)
  const spawnCmd = isWinBatch ? env.ComSpec || 'cmd.exe' : command
  const spawnArgs = isWinBatch ? ['/d', '/c', command, ...args] : [...args]

  return new Promise((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof execFile> | null = null
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      killChildProcessTree(child)
      if (settled) return
      settled = true
      cleanupAbort()
      reject(new RelayCanceledError())
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      child = execFile(
        spawnCmd,
        spawnArgs,
        {
          cwd,
          env,
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          cleanupAbort()
          if (settled) return
          settled = true
          if (signal?.aborted) {
            reject(new RelayCanceledError())
            return
          }
          if (!error) {
            resolve({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
            return
          }
          const errAny = error as NodeJS.ErrnoException & {
            code?: string | number
            killed?: boolean
            signal?: string
          }
          const exitCode = typeof errAny.code === 'number' ? errAny.code : 1
          resolve({
            exitCode,
            stdout: stdout ?? '',
            stderr: stderr ?? (errAny.message || ''),
            timedOut: Boolean(errAny.killed && errAny.signal === 'SIGTERM')
          })
        }
      )
      // The prompt is already in argv. Codex also reads piped context until EOF.
      child.stdin?.end()
    } catch (error) {
      cleanupAbort()
      if (settled) return
      settled = true
      resolve({
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error)
      })
    }
  })
}

function runOrcaCliJson(
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs = 20_000
): Promise<Record<string, unknown> | null> {
  if (signal?.aborted) {
    return Promise.reject(new RelayCanceledError())
  }
  if (customOrcaCliRunnerForTests) {
    return customOrcaCliRunnerForTests(args, signal, timeoutMs).then((res) => {
      throwIfAborted(signal)
      return res
    })
  }
  if (process.env.NODE_TEST_CONTEXT) {
    return Promise.resolve(null)
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof execFile> | null = null
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      killChildProcessTree(child)
      if (settled) return
      settled = true
      cleanupAbort()
      reject(new RelayCanceledError())
    }
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    child = execFile(
      resolveOrcaCliExecutable(),
      [...args, '--environment', 'local', '--json'],
      {
        env: buildCliEnv(),
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout) => {
        cleanupAbort()
        if (settled) return
        settled = true
        if (signal?.aborted) {
          reject(new RelayCanceledError())
          return
        }
        if (error && !stdout) {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            resolve(parsed as Record<string, unknown>)
            return
          }
          resolve(null)
        } catch {
          resolve(null)
        }
      }
    )
  })
}

function formatWorktreeSelector(wsId: string): string {
  if (
    wsId.startsWith('identity:') ||
    wsId.startsWith('id:') ||
    wsId.startsWith('folder:') ||
    wsId.startsWith('path:')
  ) {
    return wsId
  }
  return `id:${wsId}`
}

function extractTerminalHandleFromCliResult(resObj: Record<string, unknown> | null): string | null {
  if (!resObj) return null
  const result =
    resObj.result && typeof resObj.result === 'object'
      ? (resObj.result as Record<string, unknown>)
      : resObj
  const launch =
    result.launch && typeof result.launch === 'object'
      ? (result.launch as Record<string, unknown>)
      : result
  const outcome =
    launch.outcome && typeof launch.outcome === 'object'
      ? (launch.outcome as Record<string, unknown>)
      : null
  if (outcome?.kind === 'terminal' && typeof outcome.handle === 'string') return outcome.handle
  if (typeof result.agentTerminalHandle === 'string') return result.agentTerminalHandle
  if (typeof result.terminalHandle === 'string') return result.terminalHandle
  if (typeof result.terminalId === 'string') return result.terminalId
  return null
}

/**
 * Scans a workspace root (and up to depth 2 subdirectories) for `*.relay.md` contracts.
 */
export async function scanWorkspaceRelayFiles(workspacePath: string): Promise<{
  relativePath: string
  contract: RelayContract
}[]> {
  if (!workspacePath) return []
  const results: { relativePath: string; contract: RelayContract }[] = []
  const skipDirs = new Set([
    '.git',
    'node_modules',
    'dist',
    'build',
    '.orca',
    '.next',
    'vendor',
    '.venv',
    '__pycache__'
  ])

  let candidates = 0
  const visit = async (dir: string, depth: number) => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const pluginDirectory = entries.some(entry => entry.name === 'orca-plugin.json')
    for (const entry of entries) {
      if (candidates >= 40) return
      const name = entry.name
      const full = path.join(dir, name)
      if (entry.isDirectory()) {
        if (depth < 2 && !skipDirs.has(name) && !(name === 'templates' && pluginDirectory)) {
          await visit(full, depth + 1)
        }
        continue
      }
      if (!entry.isFile() || !name.toLowerCase().endsWith('.relay.md')) continue
      try {
        if ((await lstat(full)).size > 8 * 1024 * 1024) continue
        candidates++
        const rel = path.relative(workspacePath, full).split(path.sep).join('/')
        const raw = await readWorkspaceFile(workspacePath, rel)
        const parsed = parseRelayMarkdown(raw)
        if (parsed.isRelayContract && parsed.contract) {
          results.push({ relativePath: rel, contract: parsed.contract })
        }
      } catch {
        // Ignore unreadable files
      }
    }
  }

  await visit(workspacePath, 0)
  results.sort((a, b) => b.contract.updatedAt.localeCompare(a.contract.updatedAt))
  return results
}

export function detectDefaultTestCommand(workspacePath: string): string {
  if (!workspacePath || !existsSync(workspacePath)) return 'npm test'

  // PHP / Laravel / Symfony (check before package.json because Laravel often includes Vite's package.json)
  if (existsSync(path.join(workspacePath, 'artisan'))) return 'php artisan test'
  if (
    existsSync(path.join(workspacePath, 'phpunit.xml')) ||
    existsSync(path.join(workspacePath, 'phpunit.xml.dist'))
  ) {
    if (existsSync(path.join(workspacePath, 'vendor', 'bin', 'pest'))) return './vendor/bin/pest'
    if (existsSync(path.join(workspacePath, 'vendor', 'bin', 'phpunit'))) return './vendor/bin/phpunit'
    return 'phpunit'
  }
  if (
    existsSync(path.join(workspacePath, 'composer.json')) &&
    !existsSync(path.join(workspacePath, 'package.json'))
  ) {
    return 'composer test'
  }

  // JavaScript / TypeScript
  if (existsSync(path.join(workspacePath, 'pnpm-lock.yaml'))) return 'pnpm test'
  if (existsSync(path.join(workspacePath, 'yarn.lock'))) return 'yarn test'
  if (existsSync(path.join(workspacePath, 'bun.lockb')) || existsSync(path.join(workspacePath, 'bun.lock'))) {
    return 'bun test'
  }
  if (existsSync(path.join(workspacePath, 'package.json'))) return 'npm test'

  // Rust / Go / Python
  if (existsSync(path.join(workspacePath, 'Cargo.toml'))) return 'cargo test'
  if (existsSync(path.join(workspacePath, 'go.mod'))) return 'go test ./...'
  if (
    existsSync(path.join(workspacePath, 'pyproject.toml')) ||
    existsSync(path.join(workspacePath, 'pytest.ini')) ||
    existsSync(path.join(workspacePath, 'setup.cfg')) ||
    existsSync(path.join(workspacePath, 'tox.ini')) ||
    existsSync(path.join(workspacePath, 'requirements.txt'))
  ) {
    return 'pytest'
  }
  return 'npm test'
}

interface PendingLaunchOverride {
  workspaceId: string
  terminalWorkspaceId?: string
  agent: string
  role: RelayTurnRole
  hookCommandFlags: string[]
  createdAt: number
}

interface DefaultPluginSettings {
  sequentialPlanning: boolean
  implementerHarness: HarnessId
  implementerModel: string
  implementerEffort: EffortLevel
  reviewerHarness: HarnessId
  reviewerModel: string
  reviewerEffort: EffortLevel
  implementMode: ExecutionMode
  reviewMode: ExecutionMode
  autoReviewOnDone: boolean
  maxFixRounds: MaxFixRounds
  customCommandTemplate: string
}

interface TurnContract {
  workspacePath?: string
  workspaceId: string
  relayId: string
  relativePath: string
}

function statusBarForState(
  contract: RelayContract | null,
  activeSession: ActiveSessionInfo | null
): {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
} {
  if (!contract) {
    return {
      text: 'Relay: Idle',
      tone: 'neutral',
      tooltip: 'Dorca: No .relay.md contract active in this workspace'
    }
  }

  if (activeSession && activeSession.state === 'working') {
    const label = activeSession.role === 'review' ? 'Reviewing' : activeSession.role === 'fix' ? 'Fixing' : 'Implementing'
    return {
      text: `Relay: ${label}...`,
      tone: 'accent',
      tooltip: `Dorca: ${contract.title} (${activeSession.harness} / ${activeSession.model || 'default'})`
    }
  }

  const phaseMap: Record<
    RelayPhase,
    { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }
  > = {
    plan: { label: 'Plan', tone: 'neutral' },
    implement: { label: 'Implement', tone: 'accent' },
    review: {
      label: contract.review.verdict === 'FAIL' ? `FAIL (Fix ${contract.fixRound}/${contract.maxFixRounds})` : 'Review',
      tone: contract.review.verdict === 'FAIL' ? 'warning' : 'accent'
    },
    fix: { label: `Fix ${contract.fixRound}/${contract.maxFixRounds}`, tone: 'accent' },
    gate: {
      label: contract.review.verdict === 'PASS' ? 'Gate (PASS)' : 'Human Gate',
      tone: contract.review.verdict === 'PASS' ? 'success' : 'danger'
    },
    accepted: { label: 'Accepted', tone: 'success' }
  }

  const mapped = phaseMap[contract.phase]
  return {
    text: `Relay: ${mapped.label}`,
    tone: mapped.tone,
    tooltip: `Dorca: ${contract.title} — ${mapped.label}`
  }
}

export default async function activate(orca: OrcaWorkerApi) {
  const modelsCache: Partial<Record<HarnessId, ModelOption[]>> = {}
  const wslModels = new Map<string, Promise<ModelOption[]>>()
  const refreshingModels = new Set<HarnessId>()
  let activeSession: ActiveSessionInfo | null = null
  let activeSessionContract: TurnContract | null = null
  let verifyingWriter: string | null = null
  let headlessActionContract: TurnContract | null = null
  let operation: { owner: TurnContract; status: ContractOperation } | null = null
  let lastInteractiveSession: { session: ActiveSessionInfo; owner: TurnContract } | null = null
  let pendingLaunch: PendingLaunchOverride | null = null
  const reviewerTerminals = new Set<string>()
  const autoReviewedTerminals = new Set<string>()
  let activeActionAbort: AbortController | null = null
  let runningPlanningKey: string | null = null
  let busy = false
  let lastNotice: string | null = null
  let lastError: string | null = null
  let lastGitDiffSummary = ''
  let lastScopeDrift: string[] = []
  let latestView: RelayPluginState | null = null
  let workspaceContextKey: string | undefined
  let viewRequest = 0
  let latestViewRequest = 0
  let stateRevision = 0
  let refreshScheduled = false
  let pendingRefresh: 'workspace' | 'session' | null = null
  let pendingCompletion: { session: ActiveSessionInfo; terminalId: string; owner: TurnContract } | null = null

  function beginCancelableSignal(external?: AbortSignal): {
    signal: AbortSignal
    cleanup: () => void
  } {
    const controller = new AbortController()
    headlessActionContract = null
    operation = null
    activeActionAbort = controller
    const onExternalAbort = () => controller.abort()
    if (external) {
      if (external.aborted) controller.abort()
      else external.addEventListener('abort', onExternalAbort, { once: true })
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        if (external) external.removeEventListener('abort', onExternalAbort)
        if (activeActionAbort === controller) {
          activeActionAbort = null
          scheduleCompletion()
        }
      }
    }
  }

  async function actionInProgress(): Promise<RelayCommandResult> {
    return { ok: false, message: 'A Relay action is already running.', state: await buildState() }
  }

  function trackOperation(
    target: { workspaceId: string; relativePath: string | null; contract: RelayContract },
    kind: ContractOperation['kind']
  ): void {
    operation = {
      owner: { workspaceId: target.workspaceId, relayId: target.contract.id,
        relativePath: contractDocument(target.relativePath, target.contract).writtenPath },
      status: { kind, state: 'running' }
    }
  }

  function finishOperation(state: 'failed' | 'stopped'): void {
    if (operation) operation.status.state = state
  }

  async function handleActionError(
    err: unknown,
    signal: AbortSignal
  ): Promise<RelayCommandResult> {
    busy = false
    if (err instanceof RelayCanceledError || signal.aborted) {
      finishOperation('stopped')
      pendingLaunch = null
      if (headlessActionContract && activeSession?.mode === 'headless') {
        activeSession = { ...activeSession, state: 'canceled' }
      }
      lastError = null
      lastNotice = 'Canceled active Dorca operation.'
      const state = await publishState()
      return { ok: false, message: lastNotice, state }
    }
    finishOperation('failed')
    if (headlessActionContract && activeSession?.mode === 'headless') {
      activeSession = { ...activeSession, state: 'blocked' }
    }
    lastError = err instanceof Error ? err.message : String(err)
    const state = await publishState()
    return { ok: false, message: lastError, state }
  }

  async function readSettings(): Promise<DefaultPluginSettings> {
    const raw = await orca.settings.get()
    const implementerHarness = validateHarnessId(raw.defaultImplementerHarness)
    const reviewerHarness = validateHarnessId(raw.defaultReviewerHarness)
    // Orca restores manifest defaults when a text field is cleared. The label "Harness default"
    // also resolves to an empty model override, since it is outside the model ID format.
    return {
      sequentialPlanning: raw.defaultSequentialPlanning !== false,
      implementerHarness,
      implementerModel: validateModelId(raw.defaultImplementerModel, implementerHarness),
      implementerEffort: validateEffortLevel(raw.defaultImplementerEffort, 'high'),
      reviewerHarness,
      reviewerModel: validateModelId(raw.defaultReviewerModel, reviewerHarness),
      reviewerEffort: validateEffortLevel(raw.defaultReviewerEffort, 'high'),
      implementMode: validateExecutionMode(raw.defaultImplementMode, 'interactive'),
      reviewMode: validateExecutionMode(raw.defaultReviewMode, 'headless'),
      autoReviewOnDone:
        raw.defaultAutoReviewOnDone === true ||
        String(raw.defaultAutoReviewOnDone ?? '').toLowerCase() === 'true',
      maxFixRounds: validateMaxFixRounds(raw.defaultMaxFixRounds, 1),
      customCommandTemplate:
        typeof raw.customCommandTemplate === 'string' ? raw.customCommandTemplate.trim() : ''
    }
  }

  async function getStorageMap<T>(key: string): Promise<Record<string, T>> {
    const raw = await orca.storage.get(key)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, T>
    }
    return {}
  }

  async function resolveFocusedWorkspace(): Promise<{
    workspaceId: string | null
    workspaceName: string | null
    workspacePath: string | null
    branch: string | null
  }> {
    let ctx: {
      workspaceId?: string
      branch: string
      displayName: string
      terminals: { id: string; title?: string }[]
    } | null = null
    try {
      ctx = await orca.host.call('workspace.readContext')
    } catch {
      ctx = null
    }
    if (!ctx?.workspaceId) {
      return { workspaceId: null, workspaceName: null, workspacePath: null, branch: null }
    }

    let workspacePath: string | null = null
    if (orca.host.has('workspace.list')) {
      try {
        const listRes = await orca.host.call('workspace.list', { includeStatus: false })
        const ctxBranch = (ctx.branch ?? '').replace(/^refs\/heads\//, '')
        const match =
          listRes.workspaces.find((w) => w.id === ctx?.workspaceId) ??
          listRes.workspaces.find((w) => {
            const wBranch = (w.branch ?? '').replace(/^refs\/heads\//, '')
            return (
              Boolean(ctx?.displayName) &&
              w.name === ctx.displayName &&
              wBranch === ctxBranch
            )
          }) ??
          listRes.workspaces.find(
            (w) => Boolean(ctx?.displayName) && w.name === ctx.displayName && w.kind === 'folder'
          )
        if (match?.path) workspacePath = match.path
      } catch {
        // Ignore if workspace.list unavailable
      }
    }

    return {
      workspaceId: ctx.workspaceId,
      workspaceName: ctx.displayName || null,
      workspacePath,
      branch: ctx.branch || null
    }
  }

  async function fetchAndStoreModels(harness: HarnessId): Promise<ModelOption[]> {
    const prevJson = JSON.stringify(modelsCache[harness] ?? [])
    const discovered = await discoverModelsForHarness(harness)
    if (discovered.length > 0) {
      modelsCache[harness] = discovered
      try {
        const stored = await getStorageMap<ModelOption[]>(STORAGE_CUSTOM_MODELS_CACHE)
        stored[harness] = discovered
        await orca.storage.set(STORAGE_CUSTOM_MODELS_CACHE, stored as unknown as JsonValue)
      } catch {
        // Ignore storage write failures
      }
      if (JSON.stringify(discovered) !== prevJson) {
        scheduleRefresh('workspace')
      }
    }
    return modelsCache[harness] ?? []
  }

  function refreshModelsInBackground(harness: HarnessId): void {
    if (refreshingModels.has(harness)) return
    refreshingModels.add(harness)
    void fetchAndStoreModels(harness)
      .catch(() => [])
      .finally(() => {
        refreshingModels.delete(harness)
      })
  }

  async function ensureModelsLoaded(harness: HarnessId, agy?: ResolvedExecutable, force = false, signal?: AbortSignal): Promise<ModelOption[]> {
    if (harness === 'antigravity' && agy) {
      const cached = wslModels.get(agy.rawPath)
      if (cached && !force) return cached
      const pending = discoverModelsForHarness(harness, signal, undefined, agy)
      wslModels.set(agy.rawPath, pending)
      try {
        return await pending
      } finally {
        if (signal?.aborted && wslModels.get(agy.rawPath) === pending) wslModels.delete(agy.rawPath)
      }
    }
    if (harness === 'openrouter') return []
    // Use the local Codex catalog and the bundled Claude list without older persisted suggestions.
    if (harness === 'codex' || harness === 'claude') {
      if (force || !modelsCache[harness]) modelsCache[harness] = await discoverModelsForHarness(harness)
      return modelsCache[harness] ?? []
    }
    if (!force && modelsCache[harness]?.length) {
      return modelsCache[harness]!
    }
    if (!force) {
      const stored = await getStorageMap<ModelOption[]>(STORAGE_CUSTOM_MODELS_CACHE)
      if (Array.isArray(stored[harness]) && stored[harness]!.length > 0) {
        modelsCache[harness] = stored[harness]
        refreshModelsInBackground(harness)
        return modelsCache[harness]!
      }
    }
    return fetchAndStoreModels(harness)
  }

  async function readPlanningRun(key: string): Promise<PlanningRun | null> {
    return await orca.storage.get(key) as PlanningRun | null
  }

  async function buildPlanningProgress(
    workspaceId: string,
    relativePath: string,
    contract: RelayContract
  ): Promise<PlanningProgress | undefined> {
    const key = planningStorageKey(workspaceId, relativePath, contract.id)
    const run = await readPlanningRun(key)
    const brief = planningBrief(contract)
    if (contract.planning && isPlanApproved(contract)) {
      return {
        brief,
        status: 'approved',
        contributions: run?.contributions ?? [],
        totalTurns: run?.totalTurns ?? 0
      }
    }
    if (!run || (run.brief !== brief && run.initialDiskBrief !== brief)) return
    const complete = run.contributions.length === run.totalTurns
    const running = runningPlanningKey === key
    const proposalToken = !running && complete ? planningProposalToken(run) : undefined
    return {
      brief: run.brief,
      status: running ? 'running' : complete ? 'ready' : run.clarificationQuestions?.length ? 'clarification' : 'paused',
      contributions: run.contributions,
      totalTurns: run.totalTurns,
      ...(proposalToken ? { proposalToken } : {}),
      ...(!running && run.clarificationQuestions?.length ? { clarificationQuestions: run.clarificationQuestions } : {}),
      ...(!complete && run.currentAgent ? { currentAgent: run.currentAgent } : {}),
      ...(running && run.currentActivity ? { currentActivity: run.currentActivity } : {}),
      ...(running && run.startedAt ? { startedAt: run.startedAt } : {}),
      ...(run.error ? { error: run.error } : {})
    }
  }

  async function buildState(selectRelativePath?: string, selectRelayId?: string, request = ++viewRequest): Promise<RelayPluginState> {
    const revision = stateRevision
    const contextAtStart = workspaceContextKey
    const ws = await resolveFocusedWorkspace()
    const [agy, codex] = await Promise.all([
      resolveWslHarness(ws.workspacePath, 'antigravity'), resolveWslHarness(ws.workspacePath, 'codex')
    ])
    const scanned = ws.workspacePath ? await scanWorkspaceRelayFiles(ws.workspacePath) : []

    const activeByWs = await getStorageMap<string>(STORAGE_ACTIVE_CONTRACT_BY_WS)

    const selected = selectRelativePath
      ? scanned.find((entry) => entry.relativePath === selectRelativePath)
      : selectRelayId ? scanned.find((entry) => entry.contract.id === selectRelayId) : undefined
    let activeRel: string | null = null
    if (selected) {
      activeRel = selected.relativePath
      if (ws.workspaceId && activeByWs[ws.workspaceId] !== activeRel) {
        activeByWs[ws.workspaceId] = activeRel
        await orca.storage.set(STORAGE_ACTIVE_CONTRACT_BY_WS, activeByWs as unknown as JsonValue)
      }
    } else if (ws.workspaceId && activeByWs[ws.workspaceId]) {
      const saved = activeByWs[ws.workspaceId]!
      if (scanned.some((c) => c.relativePath === saved)) {
        activeRel = saved
      }
    }
    if (!activeRel && scanned.length > 0) {
      activeRel = scanned[0]!.relativePath
    }

    const activeEntry = scanned.find((c) => c.relativePath === activeRel) ?? null
    const contracts = scanned.map(({ relativePath, contract }) => summarizeContract(relativePath, contract))

    // Ensure Antigravity + active harness models are loaded
    const agyModels = await ensureModelsLoaded('antigravity', agy)
    if (activeEntry) {
      await ensureModelsLoaded(activeEntry.contract.implementer.harness, agy)
      await ensureModelsLoaded(activeEntry.contract.reviewer.harness, agy)
    }

    const fixAttempt = !busy && activeEntry && ws.workspaceId
      ? (await getStorageMap<FixAttempt>(STORAGE_FIX_ATTEMPT_BY_WS))[ws.workspaceId]
      : undefined
    const fixError = fixAttempt && activeEntry &&
      fixAttempt.relativePath === activeEntry.relativePath &&
      fixAttempt.contractUpdatedAt === activeEntry.contract.updatedAt &&
      fixAttempt.round === activeEntry.contract.fixRound + 1
      ? fixAttempt.error ?? `Fix round ${fixAttempt.round} was interrupted before the worker reported a result. You can retry it.`
      : null

    const planningProgress = activeEntry && ws.workspaceId
      ? await buildPlanningProgress(ws.workspaceId, activeEntry.relativePath, activeEntry.contract)
      : undefined
    const lastTest = ws.workspaceId && activeEntry ? await readTestResult(ws.workspaceId, activeEntry.relativePath, activeEntry.contract.id) : undefined
    const lastTestRun = lastTest && activeEntry && (
      lastTest.contractId
        ? lastTest.contractId === activeEntry.contract.id && lastTest.relativePath === activeEntry.relativePath
        : activeEntry.contract.lastTestStatus.endsWith(` @ ${lastTest.ranAt}`)
    ) ? lastTest : null
    const verificationApproval = ws.workspaceId && ws.workspacePath
      ? await readVerificationApproval(ws.workspaceId, ws.workspacePath) : undefined
    // An action may have saved a new verdict while the asynchronous scan was reading
    // the old contract. Never pair that old verdict with the newly finished operation.
    if (revision !== stateRevision) return buildState(selectRelativePath, selectRelayId, request)
    const sessionMatches = activeSessionContract?.workspaceId === ws.workspaceId &&
      activeSessionContract?.relativePath === activeRel && activeSessionContract?.relayId === activeEntry?.contract.id
    const operationMatches = operation && operation.owner.workspaceId === ws.workspaceId &&
      operation.owner.relativePath === activeRel && operation.owner.relayId === activeEntry?.contract.id
    const otherHeadlessContract = Boolean((operation && !operationMatches) || (headlessActionContract && !sessionMatches))
    const currentOperation = operationMatches && operation && (busy || operation.status.state !== 'running')
      ? { ...operation.status } : undefined
    const state: RelayPluginState = {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      workspacePath: ws.workspacePath,
      branch: ws.branch,
      contracts,
      activeRelativePath: activeRel,
      activeContract: activeEntry?.contract ?? null,
      harnesses: detectInstalledHarnesses(undefined, { antigravity: agy, codex }),
      modelsByHarness: { ...modelsCache, antigravity: agyModels },
      activeSession: sessionMatches ? activeSession : null,
      ...(currentOperation ? { operation: currentOperation } : {}),
      ...(sessionMatches && activeSession?.mode === 'interactive' && activeSession.terminalId && orca.host.has('terminal.close')
        ? { canStopInteractive: true } : {}),
      resumableSession: lastInteractiveSession && lastInteractiveSession.owner.workspaceId === ws.workspaceId &&
        lastInteractiveSession.owner.relativePath === activeRel && lastInteractiveSession.owner.relayId === activeEntry?.contract.id
        ? lastInteractiveSession.session : null,
      lastTestRun,
      ...(verificationApproval ? { verificationApproval } : {}),
      lastGitDiffSummary: otherHeadlessContract ? '' : lastGitDiffSummary,
      scopeDrift: otherHeadlessContract ? [] : lastScopeDrift,
      ...(planningProgress ? { planningProgress } : {}),
      suggestedCommitMessage:
        activeEntry?.contract &&
        (activeEntry.contract.phase === 'accepted' || activeEntry.contract.review.verdict === 'PASS')
          ? buildSuggestedCommitMessage(activeEntry.contract)
          : null,
      busy,
      ...(busy && otherHeadlessContract ? { backgroundTurnElsewhere: true } : {}),
      lastNotice: otherHeadlessContract ? null : lastNotice,
      lastError: (otherHeadlessContract ? null : lastError) ?? fixError
    }

    if (contextAtStart === workspaceContextKey && request >= latestViewRequest) {
      latestViewRequest = request
      latestView = state
      await updateStatusBar(state)
    }
    return state
  }

  async function updateStatusBar(state: RelayPluginState): Promise<void> {
    const sb = statusBarForState(state.activeContract, state.activeSession)
    try {
      await orca.host.call('statusBar.update', {
        id: 'relay-phase',
        text: sb.text,
        tone: sb.tone,
        tooltip: sb.tooltip
      })
    } catch {
      // Ignore if status bar is unavailable in tests
    }
  }

  async function publishState(selectRelativePath?: string): Promise<RelayPluginState> {
    stateRevision++
    const state = await buildState(selectRelativePath)
    if (latestView) orca.panels.post('relay.stateChanged', latestView as unknown as JsonValue)
    return state
  }

  // Orca counts an event as pending until its handler returns. Keep both workspace
  // discovery and terminal completion work out of that acknowledgement path.
  function scheduleRefresh(kind: 'workspace' | 'session') {
    if (pendingRefresh !== 'workspace') pendingRefresh = kind
    if (refreshScheduled) return
    refreshScheduled = true
    setTimeout(async () => {
      const refresh = pendingRefresh
      pendingRefresh = null
      try {
        if (refresh === 'workspace' || !latestView) {
          await publishState()
        } else if (activeSessionContract && latestView.workspaceId === activeSessionContract.workspaceId &&
            latestView.activeRelativePath === activeSessionContract.relativePath &&
            latestView.activeContract?.id === activeSessionContract.relayId) {
          const state = { ...latestView, activeSession, resumableSession: lastInteractiveSession?.session ?? null }
          latestView = state
          orca.panels.post('relay.stateChanged', state as unknown as JsonValue)
          await updateStatusBar(state)
        }
      } catch (error) {
        orca.log('Dorca could not refresh the workspace view: ' + String(error))
      } finally {
        refreshScheduled = false
        if (pendingRefresh) scheduleRefresh(pendingRefresh)
      }
    }, 100)
  }

  /**
   * Resolves the exact target contract using explicit editor input (`relayId` / `contract` /
   * `relativePath`) so multiple `.relay.md` files never get mixed up.
   */
  async function resolveTargetContract(
    input?: RelayContractActionInput,
    pinnedWorkspace?: { workspaceId: string; workspacePath: string }
  ): Promise<{
    workspaceId: string
    workspacePath: string
    relativePath: string | null
    contract: RelayContract
    diskContract: RelayContract | null
  }> {
    const ws = pinnedWorkspace ?? await resolveFocusedWorkspace()
    if (!ws.workspaceId || !ws.workspacePath) {
      throw new Error('No focused local workspace with a repository path.')
    }
    if (input?.workspaceId && input.workspaceId !== ws.workspaceId) {
      throw new Error('The agent session belongs to a different workspace.')
    }

    const scanned = await scanWorkspaceRelayFiles(ws.workspacePath)
    const activeByWs = await getStorageMap<string>(STORAGE_ACTIVE_CONTRACT_BY_WS)

    let matchedRel: string | null = null
    let diskContract: RelayContract | null = null

    if (input?.relativePath) {
      const safeRel = validateRelativeWorkspacePath(input.relativePath)
      if (!safeRel || !safeRel.toLowerCase().endsWith('.md')) throw new Error('Invalid contract path.')
      const hit = scanned.find((c) => c.relativePath === safeRel)
      const document = hit?.contract ?? parseRelayMarkdown(workspaceFile(ws.workspacePath, safeRel, 'read')).contract
      if (!document || (input.relayId && input.relayId !== document.id)) throw new Error('Contract identity does not match the selected file.')
      matchedRel = safeRel
      diskContract = document
    }

    const requestedId = input?.relayId || input?.contract?.id
    if (!matchedRel && requestedId) {
      const matches = scanned.filter((c) => c.contract.id === requestedId)
      if (matches.length !== 1) {
        throw new Error(matches.length
          ? 'More than one file has this Relay ID. Select the contract in the sidebar first.'
          : 'Save this Relay contract in the workspace before running an action.')
      }
      matchedRel = matches[0]!.relativePath
      diskContract = matches[0]!.contract
    }

    if (!matchedRel && ws.workspaceId && activeByWs[ws.workspaceId]) {
      const saved = scanned.find((c) => c.relativePath === activeByWs[ws.workspaceId])
      if (saved) {
        matchedRel = saved.relativePath
        diskContract = saved.contract
      }
    }

    if (!matchedRel && scanned.length > 0) {
      matchedRel = scanned[0]!.relativePath
      diskContract = scanned[0]!.contract
    }

    let effectiveContract: RelayContract | null = input?.contract ?? null
    if (input?.editorDocument) {
      if (!matchedRel || !diskContract) throw new Error('Save the relay contract in its workspace first.')
      const { sha256, edit } = input.editorDocument
      const raw = workspaceFile(ws.workspacePath, matchedRel, 'read').replace(/\r\n/g, '\n')
      const current = parseRelayMarkdown(raw).contract
      if (!current || current.id !== diskContract.id) throw new Error('The saved relay identity changed.')
      diskContract = current
      let text = raw
      if (hashText(raw) !== sha256) {
        const base = serializeRelayMarkdown(current)
        if (edit && Number.isSafeInteger(edit.start) && Number.isSafeInteger(edit.end) &&
            edit.start >= 0 && edit.start <= edit.end && edit.end <= base.length && typeof edit.text === 'string') {
          text = base.slice(0, edit.start) + edit.text + base.slice(edit.end)
        } else {
          text = base
        }
        if (hashText(text) !== sha256) throw new Error('The editor and saved relay differ. Save the current contract and retry.')
      }
      effectiveContract = parseRelayMarkdown(text).contract
      if (!effectiveContract) throw new Error('The editor document is not a relay contract.')
    }
    if (!effectiveContract && input?.rawMarkdown) {
      const parsed = parseRelayMarkdown(input.rawMarkdown)
      if (parsed.isRelayContract && parsed.contract) {
        effectiveContract = parsed.contract
      }
    }
    if (!effectiveContract) {
      effectiveContract = diskContract
    }
    if (!effectiveContract) {
      throw new Error('No Relay Contract (.relay.md) found. Create or open one first.')
    }
    if (diskContract && effectiveContract.id !== diskContract.id) {
      throw new Error('Contract identity does not match the selected file.')
    }

    if (matchedRel && !pinnedWorkspace) {
      activeByWs[ws.workspaceId] = matchedRel
      await orca.storage.set(STORAGE_ACTIVE_CONTRACT_BY_WS, activeByWs as unknown as JsonValue)
    }

    return {
      workspaceId: ws.workspaceId,
      workspacePath: ws.workspacePath,
      relativePath: matchedRel,
      diskContract,
      contract: {
        ...effectiveContract,
        implementMode: validateExecutionMode(effectiveContract.implementMode, 'interactive', effectiveContract.implementer.harness),
        reviewMode: validateExecutionMode(effectiveContract.reviewMode, 'headless', effectiveContract.reviewer.harness)
      }
    }
  }

  function contractDocument(relativePath: string | null, contract: RelayContract) {
    return {
      writtenPath: relativePath || `.orca/relay/${validateRelayId(contract.id)}.relay.md`,
      markdown: serializeRelayMarkdown(contract)
    }
  }

  function persistContractToDisk(
    workspacePath: string, relativePath: string | null, contract: RelayContract, expectedHash?: string
  ) {
    const doc = contractDocument(relativePath, contract)
    workspaceFile(workspacePath, doc.writtenPath, expectedHash ? 'writeChecked' : 'write', doc.markdown, expectedHash)
    return doc
  }

  function writeTurnPromptFile(
    workspacePath: string,
    contractId: string,
    content: string,
    interactiveWriter = false
  ): string {
    workspaceFile(workspacePath, '.orca/relay/.gitignore', 'create', '*\n')
    const relPath = `.orca/relay/${validateRelayId(contractId)}.turn.md`
    if (interactiveWriter) {
      const token = randomUUID()
      content = [
        `<!-- Dorca writer handoff: ${token} -->`, content, '## Finish this turn',
        'Finish all repository edits and wait for any delegated work.',
        `As your last file edit, write exactly \`${token}\` to \`.orca/relay/${validateRelayId(contractId)}.ready\`.`,
        'Then report the result. Dorca waits for this handoff before running verification and review.', ''
      ].join('\n')
    }
    workspaceFile(workspacePath, relPath, 'write', content)
    return relPath
  }

  // The turn and receipt survive a worker restart. Older contracts have no receipt requirement.
  async function writerHandedOff(root: string, id: string): Promise<boolean> {
    const prefix = `.orca/relay/${validateRelayId(id)}`
    if (!existsSync(path.join(root, prefix + '.turn.md'))) return true
    const turn = await readWorkspaceFile(root, prefix + '.turn.md')
    const token = /^<!-- Dorca writer handoff: ([a-f0-9-]{36}) -->\r?\n/.exec(turn)?.[1]
    if (!token) return true
    return existsSync(path.join(root, prefix + '.ready')) &&
      (await readWorkspaceFile(root, prefix + '.ready')).trim() === token
  }

  function cleanupTurnPromptFile(workspacePath: string, contractId: string): void {
    workspaceFile(workspacePath, `.orca/relay/${validateRelayId(contractId)}.turn.md`, 'remove')
    workspaceFile(workspacePath, `.orca/relay/${validateRelayId(contractId)}.ready`, 'remove')
  }

  async function requireApprovedPlan(target: Awaited<ReturnType<typeof resolveTargetContract>>): Promise<void> {
    if (!target.contract.planning && !target.diskContract?.planning) {
      if (!target.relativePath) return
      const key = planningStorageKey(target.workspaceId, target.relativePath, target.contract.id)
      const pending = await readPlanningRun(key)
      if (!pending || pending.initialDiskBrief !== planningBrief(target.contract)) return
    }
    if (!target.contract.planning || !isPlanApproved(target.contract) ||
        target.diskContract?.approvedPlan?.fingerprint !== target.contract.approvedPlan?.fingerprint) {
      throw new Error('Run Planning and approve the proposed plan before starting implementation.')
    }
  }

  function readPlanningContract(target: Awaited<ReturnType<typeof resolveTargetContract>>) {
    if (!target.relativePath) throw new Error('Save the Relay contract to a workspace file first.')
    const raw = workspaceFile(target.workspacePath, target.relativePath, 'read')
    const disk = parseRelayMarkdown(raw)
    if (!disk.contract || disk.contract.id !== target.contract.id) {
      throw new Error('Contract identity does not match the planning file.')
    }
    const contract = parseRelayMarkdown(serializeRelayMarkdown(target.contract)).contract!
    if (!contract.planning || contract.phase !== 'plan' || disk.contract.phase !== 'plan') {
      throw new Error('Enable Sequential Planning in the Plan phase first.')
    }
    return { raw, disk, contract, relativePath: target.relativePath }
  }

  async function handleRunPlanning(
    input?: RelayRunPlanningInput,
    signal?: AbortSignal,
    started?: (state: RelayPluginState) => void
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    const cancelable = beginCancelableSignal(signal)
    busy = true
    lastError = null
    lastNotice = null
    let checkpoint: PlanningRun | null = null
    let planningFiles: { root: string; paths: string[] } | null = null
    let failure: string | null = null
    let selectedPath: string | undefined
    try {
      const target = await resolveTargetContract(input)
      const { disk, contract, relativePath } = readPlanningContract(target)
      selectedPath = relativePath
      trackOperation(target, 'plan')
      const goalError = validateContractForImplement(contract).errors.find((error) => error.startsWith('Goal'))
      if (goalError) throw new Error('Describe your goal before running planning.')
      if (isPlanApproved(contract)) throw new Error('This plan is already approved.')

      const key = planningStorageKey(target.workspaceId, relativePath, contract.id)
      const brief = planningBrief(contract)
      const diskBrief = planningBrief(disk.contract!)
      const saved = await readPlanningRun(key)
      const prev = saved?.brief === brief && (diskBrief === saved.initialDiskBrief || diskBrief === brief)
        ? saved : null
      const awaitingClarification = Boolean(prev?.clarificationQuestions?.length)
      let feedback = typeof input?.feedback === 'string' ? sanitizeMultilineOutput(input.feedback, 4_000).trim() : ''
      if (input?.answers) {
        if (!prev || (!awaitingClarification && (!input.proposalToken || input.proposalToken !== planningProposalToken(prev)))) {
          throw new Error('These questions are no longer pending. Check the current planning step.')
        }
        const pending = awaitingClarification ? prev.clarificationQuestions : prev.contributions.at(-1)?.proposal?.openQuestions
        feedback = formatPlanningAnswers(pending ?? [], input.answers)
      }
      if (awaitingClarification && !feedback) {
        throw new Error('Answer the draft questions to continue planning.')
      }
      if (feedback && !awaitingClarification && (!prev || prev.contributions.length !== prev.totalTurns)) {
        throw new Error('Finish the current planning sequence before adding refinement feedback.')
      }
      if (prev && prev.contributions.length === prev.totalTurns && !feedback) {
        throw new Error('Review the proposed plan, then approve it or enter feedback to refine it.')
      }
      const planning = contract.planning!
      // Checkpoints from older versions used the deep schedule exclusively.
      const initialDepth = prev ? (prev.initialDepth ?? 'deep') : (planning.depth ?? 'focused')
      const scheduleConfig = { ...planning, depth: initialDepth === 'deep' ? initialDepth : undefined }
      let initialSteps = getPlanningSteps(scheduleConfig, false, prev?.skipRevision)
      const refinementSteps = getPlanningSteps(planning, true)
      const stepAt = (index: number) =>
        initialSteps[index] ?? refinementSteps[(index - initialSteps.length) % refinementSteps.length]!
      const clarificationAnswer = awaitingClarification ? feedback : prev?.clarificationAnswer
      checkpoint = {
        brief,
        initialDiskBrief: diskBrief,
        contributions: prev?.contributions ?? [],
        totalTurns: prev ? prev.totalTurns + (feedback && !awaitingClarification ? refinementSteps.length : 0) : initialSteps.length,
        feedback: (awaitingClarification ? prev?.feedback : feedback || prev?.feedback) || '',
        initialDepth,
        ...(clarificationAnswer ? { clarificationAnswer } : {}),
        ...(prev?.skipRevision ? { skipRevision: true } : {})
      }
      runningPlanningKey = key
      const turnFile = `.orca/relay/plan-${key.slice(-32)}.turn.md`
      const schemaFile = `.orca/relay/plan-${key.slice(-32)}.schema.json`
      workspaceFile(target.workspacePath, '.orca/relay/.gitignore', 'create', '*\n')
      planningFiles = { root: target.workspacePath, paths: [turnFile, schemaFile] }
      workspaceFile(target.workspacePath, schemaFile, 'write', PLANNING_OUTPUT_SCHEMA)

      while (checkpoint.contributions.length < checkpoint.totalTurns) {
        throwIfAborted(cancelable.signal)
        const index = checkpoint.contributions.length
        const step = stepAt(index)
        const agent = planning[step.slot]
        const turnStartedAt = Date.now()
        checkpoint.currentAgent = agent
        checkpoint.currentActivity = step.activity
        checkpoint.startedAt = turnStartedAt
        await orca.storage.set(key, checkpoint as unknown as JsonValue)
        const progress = await publishState(relativePath)
        if (index === (prev?.contributions.length ?? 0)) started?.(progress)
        throwIfAborted(cancelable.signal)

        const invocation = buildHeadlessInvocation({
          ...agent, role: 'plan', turnFileRelPath: turnFile, outputSchemaPath: schemaFile,
          workspaceExecutable: await resolveWslHarness(target.workspacePath, agent.harness)
        })
        const context = `Planning turn ${index + 1} (${agent.harness}, ${agent.model || 'harness default'}, ${agent.effort})`
        if ('error' in invocation) throw new Error(`${context}: ${invocation.error}`)
        const final = index === checkpoint.totalTurns - 1
        const prompt = buildPlanningPrompt(contract, step, checkpoint.contributions, checkpoint.feedback, final,
          checkpoint.clarificationAnswer)
        workspaceFile(target.workspacePath, turnFile, 'write', prompt)
        const output = await runCommandExecFile(invocation.executable.command, invocation.args,
          target.workspacePath, 600_000, cancelable.signal)
        throwIfAborted(cancelable.signal)
        const result = output.exitCode === 0 ? parsePlanningOutput(output.stdout) : null
        if (!result) {
          const detail = output.timedOut ? 'Timed out after 10 minutes.' :
            output.exitCode === 0 ? 'The agent did not return a usable planning response.' :
              sanitizeUntrustedText(output.stderr || output.stdout, 1800) || `Exited with code ${output.exitCode}.`
          throw new Error(`${context}: ${detail}`)
        }
        const clarificationQuestions = index === 0 && !final ? result.proposal?.openQuestions.slice(0, 3) : undefined
        checkpoint.contributions = [...checkpoint.contributions, {
          agent, activity: step.activity, notes: result.notes, elapsedMs: Date.now() - turnStartedAt,
          ...(final && result.proposal ? { proposal: result.proposal } : {}),
          ...(clarificationQuestions?.length ? { clarificationQuestions } : {})
        }]
        if (clarificationQuestions?.length) checkpoint.clarificationQuestions = clarificationQuestions
        if (initialDepth === 'focused' && initialSteps.length === 4 && index === 1 && result.groundedAgreement) {
          checkpoint.skipRevision = true
          initialSteps = getPlanningSteps(scheduleConfig, false, true)
          checkpoint.totalTurns -= 1
        }
        if (checkpoint.contributions.length < checkpoint.totalTurns) {
          checkpoint.currentAgent = planning[stepAt(checkpoint.contributions.length).slot]
        }
        await orca.storage.set(key, checkpoint as unknown as JsonValue)

        const current = parseRelayMarkdown(workspaceFile(target.workspacePath, relativePath, 'read')).contract
        if (!current || current.id !== contract.id || current.phase !== 'plan' ||
            ![brief, diskBrief].includes(planningBrief(current))) {
          throw new Error('The contract changed during planning. Run planning again with the current brief.')
        }
        if (checkpoint.clarificationQuestions?.length) break
      }
    } catch (err) {
      failure = cancelable.signal.aborted ? 'Planning stopped. Completed turns were kept.' :
        sanitizeUntrustedText(err instanceof Error ? err.message : String(err), 2200)
      finishOperation(cancelable.signal.aborted ? 'stopped' : 'failed')
      if (checkpoint && runningPlanningKey) {
        checkpoint.error = failure
        await orca.storage.set(runningPlanningKey, checkpoint as unknown as JsonValue)
      }
    } finally {
      if (planningFiles) {
        for (const relativePath of planningFiles.paths) {
          try {
            workspaceFile(planningFiles.root, relativePath, 'remove')
          } catch (err) {
            orca.log(String(err))
          }
        }
      }
      busy = false
      runningPlanningKey = null
      cancelable.cleanup()
    }
    lastError = failure
    lastNotice = failure ? null : checkpoint?.clarificationQuestions?.length
      ? 'Planning paused for your answers. Continue planning in the contract editor.'
      : 'Planning complete. Read the proposed plan, then approve it or request a refinement.'
    return { ok: !failure, message: failure ?? lastNotice!, state: await publishState(selectedPath) }
  }

  async function handleApprovePlan(input: RelayApprovePlanInput): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    const cancelable = beginCancelableSignal()
    lastError = null
    try {
      const target = await resolveTargetContract(input)
      const { raw, disk, contract, relativePath } = readPlanningContract(target)
      const run = await readPlanningRun(planningStorageKey(target.workspaceId, relativePath, contract.id))
      const brief = planningBrief(contract)
      if (!run || run.brief !== brief || ![brief, run.initialDiskBrief].includes(planningBrief(disk.contract!)) ||
          run.contributions.length !== run.totalTurns) {
        throw new Error('Run planning for the current brief before approving a plan.')
      }
      const { notes: text, proposal } = run.contributions.at(-1)!
      if (proposal?.openQuestions.length) {
        throw new Error('Answer the open questions and refine the plan before approving it.')
      }
      if (proposal && input.proposalToken !== planningProposalToken(run)) {
        throw new Error('Review the current proposed plan before approving it.')
      }
      const fields = input.proposedFields ?? []
      if (!Array.isArray(fields) || fields.some((field) => !['scope', 'edgeCases', 'testCommand'].includes(field))) {
        throw new Error('Choose which of the suggested contract fields to apply.')
      }
      if (fields.includes('testCommand') && !parseTestCommandSpec(proposal?.testCommand).ok) {
        throw new Error('The suggested verification command cannot be used. Refine the plan or keep the existing command.')
      }
      const finalContract = applyPlanningProposal(contract, proposal, fields)
      if (proposal) {
        const validation = validateContractForImplement(finalContract)
        if (!validation.ok) throw new Error(validation.errors.join(' '))
      }
      const now = new Date().toISOString()
      const approved: RelayContract = {
        ...finalContract, updatedAt: now,
        approvedPlan: { fingerprint: planFingerprint(finalContract, text), text },
        handoffLog: [...contract.handoffLog, `${now} [plan] Human approved the synthesized plan.`]
      }
      const markdown = serializeRelayMarkdown(approved, disk.lineEnding)
      workspaceFile(target.workspacePath, relativePath, 'writeChecked', markdown, hashText(raw))
      orca.panels.post('relay.contractUpdated', {
        relayId: approved.id, relativePath, contract: approved, rawMarkdown: markdown
      } as unknown as JsonValue)
      lastNotice = 'Plan approved. Run Implement when you’re ready.'
      return { ok: true, message: lastNotice, state: await publishState(relativePath), updatedMarkdown: markdown }
    } catch (err) {
      return handleActionError(err, cancelable.signal)
    } finally {
      cancelable.cleanup()
    }
  }

  const GIT_EVIDENCE_PATHS = [
    '--',
    '.',
    ...[...CREDENTIAL_PATH_NAMES, '.env.*', '.orca', '*.relay.md', '*.pem', '*.key', '*.p12', '*.pfx'].flatMap((name) => [
      `:(exclude,icase,glob)**/${name}`, `:(exclude,icase,glob)**/${name}/**`
    ])
  ] as const

  async function collectGitDiff(
    workspacePath: string,
    scopeEntries: readonly string[],
    testCommand: string,
    policy: TestPolicy,
    signal?: AbortSignal
  ): Promise<{ diffText: string; scopeDriftFiles: string[] }> {
    const diffFlags = [...GIT_EVIDENCE_DIFF_FLAGS, ...GIT_EVIDENCE_PATHS, ...GIT_EVIDENCE_NOISE_PATHS]
    const verifyGitResult = (result: ExecCommandOutput) => {
      if (result.exitCode !== 0) throw new Error('Unable to collect Git evidence: ' + sanitizeUntrustedText(result.stderr, 400))
      return result.stdout
    }
    const collect = async (args: string[]) => {
      const result = customExecRunnerForTests
        ? await customExecRunnerForTests('git', args, workspacePath, 10_000, signal)
        : await runLocalVerification(workspacePath, testCommand, policy, signal, args)
      return verifyGitResult(result)
    }
    const partsFromGit = customExecRunnerForTests || policy.mode === 'local'
      ? [
          await collect(['status', ...GIT_EVIDENCE_STATUS_FLAGS, ...GIT_EVIDENCE_PATHS]),
          await collect(['diff', '--stat', ...diffFlags]),
          await collect(['diff', ...diffFlags]),
          await collect(['diff', '--cached', ...diffFlags])
        ]
      : verifyGitResult(await runIsolatedCommand(workspacePath, testCommand, policy, signal, {
        evidencePaths: GIT_EVIDENCE_PATHS
      })).split('\0')
    if (partsFromGit.length !== 4) throw new Error('Git evidence returned an incomplete result.')
    const [status, stat, unstaged, staged] = partsFromGit as [string, string, string, string]

    const changedFiles: string[] = []
    if (status.trim()) {
      for (const line of status.split('\n')) {
        const cleaned = line.trimEnd()
        if (cleaned.length < 4) continue
        const rawPath = cleaned.slice(3).trim()
        const arrowIdx = rawPath.indexOf(' -> ')
        const targetPath = arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath
        const unquoted = targetPath.replace(/^"(.*)"$/, '$1')
        if (unquoted) changedFiles.push(unquoted)
      }
    }

    const scopeDriftFiles = detectScopeDrift(changedFiles, scopeEntries)
    lastScopeDrift = scopeDriftFiles

    const parts: string[] = []
    if (status.trim()) {
      parts.push(`# git status --short\n${status.trim()}`)
      const driftTag = scopeDriftFiles.length > 0 ? ` (${scopeDriftFiles.length} out-of-scope)` : ''
      lastGitDiffSummary = `${changedFiles.length || status.trim().split('\n').length} changed file(s)${driftTag}`
    } else {
      lastGitDiffSummary = 'clean working tree'
    }
    if (stat.trim()) {
      parts.push(`# git diff --stat\n${stat.trim()}`)
    }
    if (staged.trim()) {
      parts.push(`# Staged Diff (excluding lockfiles/dist)\n${staged.trim()}`)
    }
    if (unstaged.trim()) {
      parts.push(`# Unstaged Diff (excluding lockfiles/dist)\n${unstaged.trim()}`)
    }
    return {
      diffText: parts.join('\n\n') || '(working tree has no git diff)',
      scopeDriftFiles
    }
  }

  function verificationKey(workspaceId: string): string {
    return 'verification:' + hashText(workspaceId)
  }

  async function readVerificationApproval(workspaceId: string, workspacePath: string, settings?: Record<string, unknown>): Promise<VerificationApproval> {
    const saved = await orca.storage.get(verificationKey(workspaceId)) as {
      root?: string; mode?: unknown; command?: unknown; focusedCommand?: unknown
    } | null
    if (saved && typeof saved.command === 'string' && (saved.mode === 'docker' || saved.mode === 'local')) {
      try {
        if (saved.root === realpathSync.native(workspacePath)) {
          return { mode: saved.mode, command: saved.command, source: 'workspace',
            ...(typeof saved.focusedCommand === 'string' && saved.focusedCommand ? { focusedCommand: saved.focusedCommand } : {}) }
        }
      } catch {
        // A removed or moved workspace cannot reuse its saved policy.
      }
    }
    const defaults = settings ?? await orca.settings.get()
    return { mode: 'docker', command: String(defaults.approvedTestCommand ?? ''), source: 'settings' }
  }

  async function testPolicy(workspaceId: string, workspacePath: string, kind: 'focused' | 'full' = 'full'): Promise<TestPolicy> {
    const settings = await orca.settings.get()
    const approval = await readVerificationApproval(workspaceId, workspacePath, settings)
    return {
      docker: String(settings.testDockerExecutable ?? ''),
      image: String(settings.testImageId ?? ''),
      testTimeoutMinutes: Number(settings.testTimeoutMinutes ?? 2),
      command: kind === 'focused' ? approval.focusedCommand ?? '' : approval.command,
      mode: approval.mode,
      gitCommonDir: String(settings.approvedGitCommonDir ?? '')
    }
  }

  function currentInteractiveRole(workspaceId: string, relativePath: string | null, relayId: string) {
    if (activeSession?.mode === 'interactive' && activeSession.state !== 'done' && activeSession.state !== 'canceled' &&
        activeSessionContract?.workspaceId === workspaceId && activeSessionContract.relativePath === relativePath &&
        activeSessionContract.relayId === relayId) return activeSession.role
    return null
  }

  async function interactiveTurnInProgress(target: Awaited<ReturnType<typeof resolveTargetContract>>) {
    if (currentInteractiveRole(target.workspaceId, target.relativePath, target.contract.id)) return true
    return activeSession?.awaitingHandoff && activeSessionContract?.workspaceId === target.workspaceId &&
      activeSessionContract.relativePath === target.relativePath && activeSessionContract.relayId === target.contract.id &&
      !await writerHandedOff(target.workspacePath, target.contract.id)
  }

  function testResultKey(workspaceId: string, relativePath: string, relayId: string) {
    return 'verification-run:' + hashText(JSON.stringify([workspaceId, relativePath, relayId]))
  }

  async function readTestResult(workspaceId: string, relativePath: string | null, relayId: string) {
    if (relativePath) {
      const saved = await orca.storage.get(testResultKey(workspaceId, relativePath, relayId))
      if (saved) return saved as unknown as TestRunResult
    }
    return (await getStorageMap<TestRunResult>(STORAGE_LAST_TEST_BY_WS))[workspaceId]
  }

  async function executeTests(
    workspaceId: string,
    workspacePath: string,
    relativePath: string | null,
    contract: RelayContract,
    signal?: AbortSignal,
    kind: 'focused' | 'full' = 'full'
  ): Promise<TestRunResult> {
    const rawTestCommand = kind === 'focused' ? contract.focusedTestCommand! : contract.testCommand
    const parsed = parseTestCommandSpec(rawTestCommand)
    if (!parsed.ok) {
      throw new Error(parsed.error)
    }
    const policy = await testPolicy(workspaceId, workspacePath, kind)
    const run = testRunnerForTests ?? (policy.mode === 'local' ? runLocalVerification : runIsolatedTests)
    const role = currentInteractiveRole(workspaceId, relativePath, contract.id)
    const writerActive = operation?.status.kind === 'verify' && (role === 'implement' || role === 'fix' ||
      !await writerHandedOff(workspacePath, contract.id))
    const output = await run(workspacePath, rawTestCommand, policy, signal)
    throwIfAborted(signal)
    const evidence = summarizeTestOutput(output.stdout, output.stderr)
    const result: TestRunResult = {
      ranAt: new Date().toISOString(),
      command: parsed.spec.display,
      exitCode: output.exitCode,
      passed: output.exitCode === 0 && !output.timedOut,
      kind,
      ...(writerActive ? { superseded: true } : {}),
      ...evidence,
      outputExcerpt: evidence.outputExcerpt || (output.exitCode === 0 ? 'Tests passed (no output).' : 'Tests failed.'),
      ...(relativePath ? { contractId: contract.id, relativePath } : {})
    }

    if (kind === 'full' && !result.passed && policy.mode === 'docker' && !testRunnerForTests) {
      result.outputExcerpt = await appendBaselineComparison(workspacePath, policy, result, orca.storage, signal)
      throwIfAborted(signal)
    }
    if (relativePath) {
      await orca.storage.set(testResultKey(workspaceId, relativePath, contract.id), result as unknown as JsonValue)
    }
    return result
  }

  async function launchInteractiveTurn(options: {
    workspacePath: string
    workspaceId: string
    relayId: string
    relativePath: string
    role: RelayTurnRole
    harness: HarnessId
    model: string
    effort: EffortLevel
    turnFileRelPath: string
    signal?: AbortSignal
  }): Promise<{ terminalId: string | null; warning: string | null }> {
    const plan = buildInteractiveLaunchPlan({
      harness: options.harness,
      model: options.model,
      effort: options.effort,
      role: options.role,
      turnFileRelPath: options.turnFileRelPath,
      worktreeSelector: formatWorktreeSelector(options.workspaceId)
    })

    // Plugin workspace context uses a stable identity, while terminal launch hooks can report the worktree ID.
    const worktree = plan.hookCommandFlags.length > 0 && options.workspaceId.startsWith('identity:')
      ? await runOrcaCliJson(['worktree', 'show', '--worktree', options.workspaceId], options.signal, 5_000) as {
        result?: { worktree?: { id?: unknown; identity?: { key?: unknown } } }
      } | null
      : null
    const info = worktree?.result?.worktree
    const terminalWorkspaceId =
      info?.identity?.key === options.workspaceId.slice('identity:'.length) && typeof info?.id === 'string'
        ? info.id
        : undefined
    pendingLaunch = {
      workspaceId: options.workspaceId,
      terminalWorkspaceId,
      agent: plan.orcaAgentId,
      role: options.role,
      hookCommandFlags: plan.hookCommandFlags,
      createdAt: Date.now()
    }

    let terminalId: string | null = null
    throwIfAborted(options.signal)
    const cliRes = await runOrcaCliJson(plan.cliArgs, options.signal, 30_000)
    throwIfAborted(options.signal)
    if (cliRes) {
      if (cliRes.ok === false) {
        const errObj =
          cliRes.error && typeof cliRes.error === 'object'
            ? (cliRes.error as Record<string, unknown>)
            : null
        pendingLaunch = null
        return {
          terminalId: null,
          warning: sanitizeUntrustedText(
            String(errObj?.message ?? `Failed to launch ${options.harness}.`),
            240
          )
        }
      }
      terminalId = extractTerminalHandleFromCliResult(cliRes)
    } else {
      // Fallback to Host API 1.3 `agent.launch` (hooks will still inject model/read-only flags)
      throwIfAborted(options.signal)
      try {
        const res = await orca.host.call('agent.launch', {
          workspaceId: options.workspaceId,
          agent: plan.orcaAgentId,
          prompt: plan.shortPrompt
        })
        terminalId = res?.terminalId ?? null
      } catch (err) {
        pendingLaunch = null
        return {
          terminalId: null,
          warning: err instanceof Error ? err.message : String(err)
        }
      }
    }

    if (options.signal?.aborted) {
      pendingLaunch = null
      if (terminalId && orca.host.has('terminal.close')) {
        try {
          await orca.host.call('terminal.close', { terminalId })
        } catch {
          // Ignore close errors during cancellation
        }
      }
      throw new RelayCanceledError()
    }

    if (terminalId && options.role === 'review') {
      reviewerTerminals.add(terminalId)
    }

    activeSession = {
      role: options.role,
      harness: options.harness,
      model: options.model,
      mode: 'interactive',
      terminalId,
      sessionId: null,
      state: 'working',
      startedAt: Date.now()
    }
    activeSessionContract = {
      workspacePath: options.workspacePath,
      workspaceId: options.workspaceId,
      relayId: options.relayId,
      relativePath: options.relativePath
    }
    lastInteractiveSession = { session: activeSession, owner: activeSessionContract }

    return { terminalId, warning: null }
  }

  async function applyReviewVerdict(options: {
    workspacePath: string
    relativePath: string | null
    contract: RelayContract
    verdict: ReviewVerdict
    expectedHash?: string
    notifyEditor?: boolean
  }): Promise<{ contract: RelayContract; markdown: string }> {
    const updated = recordReviewVerdict(options.contract, options.verdict)
    const { writtenPath, markdown } = persistContractToDisk(
      options.workspacePath,
      options.relativePath,
      updated,
      options.expectedHash
    )
    if (options.notifyEditor !== false) {
      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
    }

    try {
      await orca.host.call('notifications.show', {
        title: `Dorca: Review ${updated.review.verdict}`,
        body: updated.review.summary
      })
    } catch {
      // Ignore notification errors in headless tests
    }

    return { contract: updated, markdown }
  }

  // --- Handlers ---

  async function handleApproveVerification(input: RelayApproveVerificationInput): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    const action = beginCancelableSignal()
    try {
      if (!input?.workspaceId || !input.workspacePath || !input.relativePath || !input.relayId ||
          (input.mode !== 'docker' && input.mode !== 'local')) {
        throw new Error('Select the saved contract and its verification mode before approving the command.')
      }
      const target = await resolveTargetContract({
        workspaceId: input.workspaceId, relativePath: input.relativePath, relayId: input.relayId
      })
      const parsed = parseTestCommandSpec(target.diskContract?.testCommand)
      const requested = parseTestCommandSpec(input.command)
      if (!parsed.ok) throw new Error(parsed.error)
      if (!requested.ok || parsed.spec.display !== requested.spec.display) {
        throw new Error('The saved test command changed. Check it before approving verification.')
      }
      const root = realpathSync.native(target.workspacePath)
      if (input.workspacePath !== target.workspacePath) {
        throw new Error('The workspace path changed. Check the selected workspace before approving verification.')
      }
      throwIfAborted(action.signal)
      const savedFocused = target.diskContract?.focusedTestCommand?.trim() ?? ''
      const focused = savedFocused ? parseTestCommandSpec(savedFocused) : null
      if (focused && !focused.ok) throw new Error(focused.error)
      const focusedCommand = focused?.ok ? focused.spec.display : ''
      const requestedFocus = input.focusedCommand?.trim() ? parseTestCommandSpec(input.focusedCommand) : null
      if (requestedFocus && !requestedFocus.ok) throw new Error(requestedFocus.error)
      if ((requestedFocus?.ok ? requestedFocus.spec.display : '') !== focusedCommand) {
        throw new Error('The saved focused command changed. Check it before approving verification.')
      }
      await orca.storage.set(verificationKey(target.workspaceId), {
        root, mode: input.mode, command: parsed.spec.display, ...(focusedCommand ? { focusedCommand } : {})
      })
      lastError = null
      lastNotice = `Approved ${parsed.spec.display} for ${input.mode === 'local' ? 'local' : 'Docker'} verification in this workspace.`
      return { ok: true, message: lastNotice, state: await publishState(target.relativePath ?? undefined) }
    } catch (err) {
      return handleActionError(err, action.signal)
    } finally {
      action.cleanup()
    }
  }

  async function handleRunTests(
    input?: RelayContractActionInput,
    signal?: AbortSignal,
    started?: (state: RelayPluginState) => void
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      trackOperation(target, 'verify')
      const expectedHash = target.relativePath ? hashText(workspaceFile(target.workspacePath, target.relativePath, 'read')) : undefined
      const verifying = await publishState()
      throwIfAborted(cancelable.signal)
      started?.(verifying)
      const testRun = await executeTests(
        target.workspaceId,
        target.workspacePath,
        target.relativePath,
        target.contract,
        cancelable.signal
      )
      if (!testRun.passed) finishOperation('failed')
      const updated: RelayContract = {
        ...target.contract,
        lastTestStatus: `${testRun.passed ? 'PASS' : 'FAIL'} ${testRun.kind ?? 'full'} (exit ${testRun.exitCode ?? '?'}) @ ${testRun.ranAt}`,
        updatedAt: new Date().toISOString()
      }
      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated,
        expectedHash
      )
      busy = false
      lastNotice = `Tests ${testRun.passed ? 'passed' : 'failed'} (${testRun.command}).`
      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
      const state = await publishState(writtenPath)
      return { ok: testRun.passed, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      return handleActionError(err, cancelable.signal)
    } finally {
      cancelable.cleanup()
      busy = false
    }
  }

  async function openRouterKey(config: RelayContract['implementer']): Promise<string | null> {
    if (config.harness !== 'openrouter') return null
    if (!validateModelId(config.model, config.harness)) throw new Error('Enter an OpenRouter model ID for this role.')
    const key = await orca.secrets.get(OPENROUTER_SECRET)
    if (!key) throw new Error('Save an OpenRouter API key in the Dorca panel.')
    return key
  }

  async function startHeadlessTurn(
    owner: TurnContract,
    role: RelayTurnRole,
    config: RelayContract['implementer'],
    signal: AbortSignal,
    started?: (state: RelayPluginState) => void
  ): Promise<void> {
    activeSession = {
      role, harness: config.harness, model: config.model, mode: 'headless',
      terminalId: null, sessionId: null, state: 'working', startedAt: Date.now()
    }
    activeSessionContract = owner
    headlessActionContract = owner
    lastNotice = null
    const state = await publishState()
    throwIfAborted(signal)
    started?.(state)
  }

  async function runHeadlessTurn(options: {
    role: RelayTurnRole
    config: RelayContract['implementer']
    key: string | null
    prompt: string
    turnFileRelPath: string
    workspacePath: string
    contractPath: string
    customCommandTemplate: string
    signal: AbortSignal
  }): Promise<ExecCommandOutput> {
    const { role, config, key, prompt, turnFileRelPath, workspacePath, contractPath, customCommandTemplate, signal } = options
    if (key !== null) {
      let openRouterUsage: OpenRouterTurnUsage | undefined
      const stdout = await runOpenRouterTurn({
        key, model: config.model, review: role === 'review', prompt, workspacePath, contractPath, signal,
        onUsage: (usage) => { openRouterUsage = usage }
      })
      throwIfAborted(signal)
      return { stdout, stderr: '', exitCode: 0, ...(openRouterUsage ? { openRouterUsage } : {}) }
    }
    const inv = buildHeadlessInvocation({ ...config, role, turnFileRelPath, customCommandTemplate,
      workspaceExecutable: await resolveWslHarness(workspacePath, config.harness) })
    if ('error' in inv) throw new Error(inv.error)
    return runCommandExecFile(inv.executable.command, inv.args, workspacePath, 180_000, signal)
  }

  async function finishHeadlessImplementation(
    workspace: { workspaceId: string; workspacePath: string },
    writtenPath: string,
    contract: RelayContract,
    markdown: string,
    cancelable: ReturnType<typeof beginCancelableSignal>
  ): Promise<RelayCommandResult> {
    throwIfAborted(cancelable.signal)
    if (activeSession) activeSession = { ...activeSession, state: 'done' }
    if (contract.autoReview) {
      const owner = { workspaceId: workspace.workspaceId, relativePath: writtenPath, relayId: contract.id }
      return handleRunReview(owner, undefined, undefined, {
        ...workspace, cancelable, expectedHash: hashText(markdown)
      })
    }
    busy = false
    const state = await publishState()
    return { ok: true, message: lastNotice!, state, updatedMarkdown: markdown }
  }

  async function handleRunImplement(
    input?: RelayContractActionInput,
    signal?: AbortSignal,
    started?: (state: RelayPluginState) => void
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      if (await interactiveTurnInProgress(target)) {
        busy = false
        return actionInProgress()
      }
      trackOperation(target, 'implement')
      await requireApprovedPlan(target)
      const check = validateContractForImplement(target.contract)
      if (!check.ok) {
        busy = false
        lastError = check.errors.join(' ')
        const state = await publishState()
        return { ok: false, message: lastError, state }
      }

      const settings = await readSettings()
      const key = await openRouterKey(target.contract.implementer)
      throwIfAborted(cancelable.signal)
      const updated: RelayContract = {
        ...target.contract,
        phase: 'implement',
        lastTestStatus: 'not run',
        updatedAt: new Date().toISOString(),
        handoffLog: [
          ...target.contract.handoffLog,
          `${new Date().toISOString()} [implement] Launched ${target.contract.implementer.harness} (${target.contract.implementer.model || 'default'}, ${target.contract.implementMode}).`
        ]
      }
      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
      )
      const turnPrompt = buildTurnPromptFileContent({
        role: 'implement',
        contract: updated,
        contractRelativePath: writtenPath
      })
      const turnFileRelPath = writeTurnPromptFile(target.workspacePath, updated.id, turnPrompt, updated.implementMode === 'interactive')

      if (updated.implementMode === 'headless') {
        await startHeadlessTurn({
          workspaceId: target.workspaceId, relayId: updated.id, relativePath: writtenPath
        }, 'implement', updated.implementer, cancelable.signal, started)
        const out = await runHeadlessTurn({
          role: 'implement', config: updated.implementer, key, prompt: turnPrompt,
          turnFileRelPath, workspacePath: target.workspacePath, contractPath: writtenPath,
          customCommandTemplate: settings.customCommandTemplate, signal: cancelable.signal
        })
        if (out.exitCode !== 0 || out.timedOut) {
          throw new Error(
            sanitizeUntrustedText(out.stderr || out.stdout || 'Headless implement failed.', 300)
          )
        }
        lastNotice = `Headless Implement finished (${updated.implementer.model || updated.implementer.harness}). ${key ? out.stdout + ' ' : ''}Ready for Review.`
        const completed = withOpenRouterUsage(updated, 'implement', out.openRouterUsage)
        const finalMarkdown = completed === updated ? markdown
          : persistContractToDisk(target.workspacePath, writtenPath, completed, hashText(markdown)).markdown
        return await finishHeadlessImplementation(target, writtenPath, completed, finalMarkdown, cancelable)
      } else {
        await publishState()
        const launch = await launchInteractiveTurn({
          workspacePath: target.workspacePath,
          workspaceId: target.workspaceId,
          relayId: updated.id,
          relativePath: writtenPath,
          role: 'implement',
          harness: updated.implementer.harness,
          model: updated.implementer.model,
          effort: updated.implementer.effort,
          turnFileRelPath,
          signal: cancelable.signal
        })
        if (launch.warning) {
          throw new Error(launch.warning)
        }
        lastNotice = `Launched clean Implement tab (${updated.implementer.harness} / ${updated.implementer.model || 'default'}).`
      }

      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
      busy = false
      const state = await publishState(writtenPath)
      return { ok: true, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      return handleActionError(err, cancelable.signal)
    } finally {
      cancelable.cleanup()
      busy = false
    }
  }

  async function handleRunReview(
    input?: RelayContractActionInput,
    signal?: AbortSignal,
    started?: (state: RelayPluginState) => void,
    continuation?: {
      workspaceId: string
      workspacePath: string
      cancelable: ReturnType<typeof beginCancelableSignal>
      expectedHash: string
    }
  ): Promise<RelayCommandResult> {
    if (activeActionAbort && !continuation) return actionInProgress()
    busy = true
    lastError = null
    const cancelable = continuation?.cancelable ?? beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input, continuation)
      const handedOff = await writerHandedOff(target.workspacePath, target.contract.id)
      const role = currentInteractiveRole(target.workspaceId, target.relativePath, target.contract.id)
      if (role === 'review') {
        busy = false
        return actionInProgress()
      }
      if (!handedOff || role === 'implement' || role === 'fix') {
        busy = false
        const message = 'Waiting for the writer to finish. Open its Orca tab to check the final handoff in the turn instructions.'
        return { ok: false, message, state: await publishState() }
      }
      if (activeSession?.mode === 'interactive' && activeSession.role !== 'review' &&
          activeSessionContract?.workspaceId === target.workspaceId && activeSessionContract.relayId === target.contract.id &&
          activeSessionContract.relativePath === target.relativePath) verifyingWriter = activeSession.terminalId
      trackOperation(target, 'review')
      const { writtenPath: contractPath } = contractDocument(target.relativePath, target.contract)
      const expectedHash = target.relativePath
        ? hashText(workspaceFile(target.workspacePath, target.relativePath, 'read'))
        : undefined
      if (continuation && expectedHash !== continuation.expectedHash) {
        throw new Error('The contract changed during the background turn. Check it before running Review.')
      }
      if (target.diskContract?.phase === 'plan' && (target.contract.planning || target.diskContract.planning)) {
        throw new Error('Run Implement before reviewing code changes.')
      }
      if (!supportsReadOnlyReview(target.contract.reviewer.harness)) {
        throw new Error('Choose Antigravity, Claude Code, Codex, Gemini CLI, or OpenRouter for Read-Only Review.')
      }
      const settings = await readSettings()
      const key = await openRouterKey(target.contract.reviewer)
      throwIfAborted(cancelable.signal)
      if (target.contract.reviewMode === 'headless') {
        await startHeadlessTurn({
          workspaceId: target.workspaceId, relayId: target.contract.id, relativePath: contractPath
        }, 'review', target.contract.reviewer, cancelable.signal, started)
      } else {
        const reviewing = await publishState()
        throwIfAborted(cancelable.signal)
        started?.(reviewing)
      }

      // 1. Gather real git diff (without noisy lockfiles) + run real tests first
      const { diffText: gitDiff, scopeDriftFiles } = await collectGitDiff(
        target.workspacePath,
        target.contract.scope,
        target.contract.testCommand,
        await testPolicy(target.workspaceId, target.workspacePath),
        cancelable.signal
      )
      throwIfAborted(cancelable.signal)
      const kind = target.contract.fixRound > 0 && target.contract.focusedTestCommand ? 'focused' : 'full'
      const testRun = await executeTests(
        target.workspaceId,
        target.workspacePath,
        target.relativePath,
        target.contract,
        cancelable.signal, kind
      )
      throwIfAborted(cancelable.signal)

      const reviewingContract: RelayContract = {
        ...target.contract,
        review: target.diskContract?.review ?? target.contract.review,
        phase: 'review',
        lastTestStatus: `${testRun.passed ? 'PASS' : 'FAIL'} ${testRun.kind ?? 'full'} (exit ${testRun.exitCode ?? '?'}) @ ${testRun.ranAt}`,
        updatedAt: new Date().toISOString()
      }
      // The contract can live inside the watched development plugin folder. Save the headless
      // verdict and test status together so a reload cannot stop the reviewer mid-turn.
      const { writtenPath, markdown } =
        reviewingContract.reviewMode === 'headless'
          ? contractDocument(target.relativePath, reviewingContract)
          : persistContractToDisk(target.workspacePath, target.relativePath, reviewingContract, expectedHash)

      const turnPrompt = buildTurnPromptFileContent({
        role: 'review',
        contract: reviewingContract,
        contractRelativePath: writtenPath,
        gitDiff,
        scopeDriftFiles,
        testExitCode: testRun.exitCode,
        testCommand: testRun.command,
        testKind: testRun.kind,
        testOutput: testRun.outputExcerpt
      })
      const turnFileRelPath = writeTurnPromptFile(
        target.workspacePath,
        reviewingContract.id,
        turnPrompt
      )
      verifyingWriter = null

      if (reviewingContract.reviewMode === 'headless') {
        const out = await runHeadlessTurn({
          role: 'review', config: reviewingContract.reviewer, key, prompt: turnPrompt,
          turnFileRelPath, workspacePath: target.workspacePath, contractPath: writtenPath,
          customCommandTemplate: settings.customCommandTemplate, signal: cancelable.signal
        })
        const parsedVerdict = out.exitCode === 0 && !out.timedOut ? parseReviewVerdictOutput(out.stdout) : null
        if (!parsedVerdict) {
          throw new Error(
            `Reviewer did not return valid verdict JSON (exit ${out.exitCode ?? '?'}). Output: ${sanitizeUntrustedText(out.stdout || out.stderr, 220)}`
          )
        }

        if (reconcileReviewFindings(reviewingContract.review, parsedVerdict).verdict === 'PASS' && !testRun.passed) {
          const message = 'Verification failed. Check the test output before rerunning Review.'
          const pending = withOpenRouterUsage({
            ...reviewingContract,
            review: { ...reviewingContract.review, verdict: 'PENDING', summary: message, evidence: '', counterexample: null }
          }, 'review', out.openRouterUsage)
          persistContractToDisk(target.workspacePath, writtenPath, pending, expectedHash)
          trackOperation(target, 'verify')
          throw new Error(message)
        }

        const applied = await applyReviewVerdict({
          workspacePath: target.workspacePath,
          relativePath: writtenPath,
          contract: withOpenRouterUsage(reviewingContract, 'review', out.openRouterUsage),
          verdict: parsedVerdict,
          expectedHash,
          // The originating editor's file watcher sees this result. Another worktree may have the same Relay ID.
          notifyEditor: false
        })
        if (activeSession) activeSession = { ...activeSession, state: 'done' }
        lastNotice = `Headless Review verdict: ${applied.contract.review.verdict}.`
        busy = false
        const state = await publishState()
        return {
          ok: true,
          message: lastNotice,
          state,
          updatedMarkdown: applied.markdown
        }
      }

      // Interactive Read-Only Review Tab
      const launch = await launchInteractiveTurn({
        workspacePath: target.workspacePath,
        workspaceId: target.workspaceId,
        relayId: reviewingContract.id,
        relativePath: writtenPath,
        role: 'review',
        harness: reviewingContract.reviewer.harness,
        model: reviewingContract.reviewer.model,
        effort: reviewingContract.reviewer.effort,
        turnFileRelPath,
        signal: cancelable.signal
      })
      if (launch.warning) {
        throw new Error(launch.warning)
      }
      lastNotice = `Launched Read-Only Reviewer tab (${reviewingContract.reviewer.harness} / ${reviewingContract.reviewer.model || 'default'}). Dorca will capture the verdict when the reviewer finishes.`
      if (!continuation) {
        orca.panels.post('relay.contractUpdated', {
          relayId: reviewingContract.id,
          relativePath: writtenPath,
          contract: reviewingContract,
          rawMarkdown: markdown
        } as unknown as JsonValue)
      }
      busy = false
      const state = await publishState(continuation ? undefined : writtenPath)
      return { ok: true, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      return handleActionError(err, cancelable.signal)
    } finally {
      verifyingWriter = null
      cancelable.cleanup()
      busy = false
    }
  }

  async function handleCaptureVerdict(
    input?: RelayCaptureVerdictInput,
    completion?: { workspaceId: string; workspacePath: string; stillCurrent: () => boolean }
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    headlessActionContract = null
    lastError = null
    try {
      const target = await resolveTargetContract(input, completion)
      const role = currentInteractiveRole(target.workspaceId, target.relativePath, target.contract.id)
      if (role === 'implement' || role === 'fix' ||
          !await writerHandedOff(target.workspacePath, target.contract.id)) {
        return { ok: false, message: 'Wait for the writer to finish, then run Review on its completed edits.', state: await buildState() }
      }
      let verdict: ReviewVerdict | null = input?.verdict ?? null

      if (!verdict && input?.rawText) {
        verdict = parseReviewVerdictOutput(input.rawText)
      }

      if (!verdict && activeSession?.terminalId && orca.host.has('terminal.read')) {
        if (activeSession.role !== 'review' || activeSessionContract?.workspaceId !== target.workspaceId ||
            activeSessionContract.relayId !== target.contract.id || activeSessionContract.relativePath !== target.relativePath) {
          throw new Error('The active reviewer session belongs to a different contract.')
        }
        const readRes = await orca.host.call('terminal.read', {
          terminalId: activeSession.terminalId,
          maxLines: 500
        })
        verdict = parseTerminalReviewVerdict(readRes.lines)
      }

      if (!verdict) {
        throw new Error(
          'Could not find a valid Reviewer JSON verdict. Ensure the Reviewer printed <<<AGENT_RELAY_VERDICT_JSON ... >>> or paste the JSON.'
        )
      }

      const raw = target.relativePath ? workspaceFile(target.workspacePath, target.relativePath, 'read') : null
      const saved = raw === null ? null : parseRelayMarkdown(raw).contract
      if (raw !== null && saved?.id !== target.contract.id) throw new Error('The saved contract identity changed.')
      if (completion && (!completion.stillCurrent() || saved?.phase !== 'review')) {
        return { ok: false, message: 'The review is no longer current.', state: await buildState() }
      }
      if (saved && JSON.stringify(saved.review) === JSON.stringify(reconcileReviewFindings(saved.review, verdict))) {
        return { ok: true, message: 'Review verdict already captured.', state: await buildState() }
      }
      const applied = await applyReviewVerdict({
        workspacePath: target.workspacePath,
        relativePath: target.relativePath,
        contract: input?.contract || input?.rawMarkdown || input?.editorDocument
          ? { ...target.contract, review: saved?.review ?? target.contract.review }
          : saved ?? target.contract,
        verdict,
        expectedHash: raw === null ? undefined : hashText(raw)
      })
      if (role === 'review' && activeSession && activeSessionContract) {
        activeSession = { ...activeSession, state: 'done' }
        lastInteractiveSession = { session: activeSession, owner: activeSessionContract }
      }
      lastNotice = `Captured Review verdict: ${applied.contract.review.verdict}.`
      const state = await publishState(target.relativePath ?? undefined)
      return {
        ok: true,
        message: lastNotice,
        state,
        updatedMarkdown: applied.markdown
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      const state = await publishState()
      return { ok: false, message: lastError, state }
    }
  }

  async function handleConvertCounterexampleAndFix(
    input?: RelayContractActionInput,
    signal?: AbortSignal,
    started?: (state: RelayPluginState) => void
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    let attempt: FixAttempt | undefined
    let fixAttempts: Record<string, FixAttempt> | undefined
    try {
      const target = await resolveTargetContract(input)
      if (await interactiveTurnInProgress(target)) {
        busy = false
        return actionInProgress()
      }
      trackOperation(target, 'fix')
      const expectedHash = target.relativePath && target.contract.implementMode === 'headless'
        ? hashText(workspaceFile(target.workspacePath, target.relativePath, 'read'))
        : undefined
      await requireApprovedPlan(target)
      const updated = {
        ...convertCounterexampleToEdgeCase({ ...target.contract, review: target.diskContract?.review ?? target.contract.review }),
        lastTestStatus: 'not run'
      }
      if (updated.planning && updated.approvedPlan) {
        updated.approvedPlan = {
          ...updated.approvedPlan,
          fingerprint: planFingerprint(updated, updated.approvedPlan.text)
        }
      }
      const settings = await readSettings()
      const key = await openRouterKey(target.contract.implementer)
      throwIfAborted(cancelable.signal)

      // Record the attempt outside the contract so it survives a worker reload without using a round.
      const { writtenPath } = contractDocument(target.relativePath, updated)
      let completed = updated
      const priorTest = await readTestResult(target.workspaceId, target.relativePath, target.contract.id)
      const turnPrompt = buildTurnPromptFileContent({
        role: 'fix',
        ...(priorTest && target.contract.lastTestStatus.endsWith(' @ ' + priorTest.ranAt) ? {
          testCommand: priorTest.command, testKind: priorTest.kind ?? 'full',
          testExitCode: priorTest.exitCode, testOutput: priorTest.outputExcerpt
        } : {}),
        contract: updated,
        contractRelativePath: writtenPath
      })
      const turnFileRelPath = writeTurnPromptFile(target.workspacePath, updated.id, turnPrompt, updated.implementMode === 'interactive')
      // A failed headless Fix may edit files before it exits. Keep its prior evidence for diagnosis,
      // but require a fresh full result even if the runner never completes the contract transition.
      if (priorTest && target.contract.lastTestStatus.endsWith(' @ ' + priorTest.ranAt)) {
        await orca.storage.set(testResultKey(target.workspaceId, writtenPath, updated.id),
          { ...priorTest, superseded: true } as unknown as JsonValue)
      }

      fixAttempts = await getStorageMap<FixAttempt>(STORAGE_FIX_ATTEMPT_BY_WS)
      attempt = {
        relativePath: writtenPath,
        contractUpdatedAt: target.contract.updatedAt,
        round: updated.fixRound
      }
      fixAttempts[target.workspaceId] = attempt
      await orca.storage.set(STORAGE_FIX_ATTEMPT_BY_WS, fixAttempts as unknown as JsonValue)

      if (updated.implementMode === 'headless') {
        await startHeadlessTurn({
          workspaceId: target.workspaceId, relayId: updated.id, relativePath: writtenPath
        }, 'fix', updated.implementer, cancelable.signal, started)
        const out = await runHeadlessTurn({
          role: 'fix', config: updated.implementer, key, prompt: turnPrompt,
          turnFileRelPath, workspacePath: target.workspacePath, contractPath: writtenPath,
          customCommandTemplate: settings.customCommandTemplate, signal: cancelable.signal
        })
        if (out.exitCode !== 0 || out.timedOut) {
          throw new Error(sanitizeUntrustedText(out.stderr || out.stdout || 'Fix run failed.', 260))
        }
        completed = withOpenRouterUsage(updated, 'fix', out.openRouterUsage)
        lastNotice = `Fix round ${updated.fixRound}/${updated.maxFixRounds} completed (headless). Re-run Review.`
      } else {
        await publishState()
        const launch = await launchInteractiveTurn({
          workspacePath: target.workspacePath,
          workspaceId: target.workspaceId,
          relayId: updated.id,
          relativePath: writtenPath,
          role: 'fix',
          harness: updated.implementer.harness,
          model: updated.implementer.model,
          effort: updated.implementer.effort,
          turnFileRelPath,
          signal: cancelable.signal
        })
        if (launch.warning) throw new Error(launch.warning)
        lastNotice = `Added blocking findings to the test targets and launched Fix round ${updated.fixRound}/${updated.maxFixRounds}.`
      }

      throwIfAborted(cancelable.signal)
      const { markdown } = contractDocument(writtenPath, completed)
      workspaceFile(target.workspacePath, writtenPath, expectedHash ? 'writeChecked' : 'write', markdown, expectedHash)
      if (updated.implementMode === 'headless') {
        return await finishHeadlessImplementation(target, writtenPath, completed, markdown, cancelable)
      }
      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
      busy = false
      const state = await publishState(writtenPath)
      return { ok: true, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      if (attempt && fixAttempts && !cancelable.signal.aborted && !(err instanceof RelayCanceledError)) {
        attempt.error = sanitizeUntrustedText(err instanceof Error ? err.message : String(err), 500)
        await orca.storage.set(STORAGE_FIX_ATTEMPT_BY_WS, fixAttempts as unknown as JsonValue).catch(() => {})
      }
      return handleActionError(err, cancelable.signal)
    } finally {
      cancelable.cleanup()
      busy = false
    }
  }

  async function handleGateDecision(input: RelayGateDecisionInput): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    if (input.decision === 'replanWithFindings') return handleReplanWithFindings(input)
    headlessActionContract = null
    lastError = null
    try {
      const target = await resolveTargetContract(input)
      if (input.decision === 'resumeSession') {
        const owner = lastInteractiveSession?.owner
        const targetSession = owner && owner.workspaceId === target.workspaceId && owner.relativePath === target.relativePath &&
          owner.relayId === target.contract.id ? lastInteractiveSession?.session : null
        if (targetSession?.sessionId && orca.host.has('agent.resume')) {
          const res = await orca.host.call('agent.resume', {
            workspaceId: target.workspaceId,
            agent: (targetSession.harness === 'custom' ? 'antigravity' : targetSession.harness) as 'antigravity',
            sessionId: targetSession.sessionId
          })
          if (res.terminalId && orca.host.has('terminal.focus')) {
            await orca.host.call('terminal.focus', { terminalId: res.terminalId })
          }
          lastNotice = 'Resumed agent session.'
          const state = await publishState(target.relativePath ?? undefined)
          return { ok: true, message: lastNotice, state }
        }
        if (targetSession?.terminalId && orca.host.has('terminal.focus')) {
          await orca.host.call('terminal.focus', { terminalId: targetSession.terminalId })
          lastNotice = 'Focused active session terminal.'
          const state = await publishState(target.relativePath ?? undefined)
          return { ok: true, message: lastNotice, state }
        }
        throw new Error('No active session or terminal ID available to resume.')
      }

      if (input.decision === 'accept' && (target.contract.planning || target.diskContract?.planning) &&
          target.diskContract?.phase !== 'gate') {
        throw new Error('Finish implementation and review before accepting the contract.')
      }
      if (input.decision === 'accept') {
        const role = currentInteractiveRole(target.workspaceId, target.relativePath, target.contract.id)
        if (role === 'implement' || role === 'fix' || !await writerHandedOff(target.workspacePath, target.contract.id)) {
          throw new Error('Finish the active agent turn before accepting this contract.')
        }
        const run = await readTestResult(target.workspaceId, target.relativePath, target.contract.id)
        if (!target.diskContract || !hasPassingFullSuite(target.diskContract, run, target.relativePath)
          || !hasPassingFullSuite(target.contract, run, target.relativePath)) {
          throw new Error('Run the full verification suite successfully for this contract before accepting it.')
        }
      }
      const nextPhase: RelayPhase = input.decision === 'accept' ? 'accepted' : 'plan'
      const updated: RelayContract = {
        ...target.contract,
        phase: nextPhase,
        ...(input.decision === 'replan' ? { fixRound: 0 } : {}),
        updatedAt: new Date().toISOString(),
        handoffLog: [
          ...target.contract.handoffLog,
          `${new Date().toISOString()} [gate] Human decision: ${input.decision.toUpperCase()}.`
        ]
      }
      if (input.decision === 'replan') delete updated.approvedPlan
      if (input.decision === 'accept') cleanupTurnPromptFile(target.workspacePath, updated.id)
      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
      )
      lastScopeDrift = []
      lastNotice =
        input.decision === 'accept'
          ? 'Relay contract accepted! Cleaned temporary turn handoff files.'
          : 'Returned to Plan phase for revision.'
      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
      const state = await publishState(writtenPath)
      return { ok: true, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      const state = await publishState()
      return { ok: false, message: lastError, state }
    }
  }

  async function handleReplanWithFindings(input: RelayGateDecisionInput): Promise<RelayCommandResult> {
    const cancelable = beginCancelableSignal()
    busy = true
    lastError = null
    lastNotice = null
    try {
      const target = await resolveTargetContract(input)
      trackOperation(target, 'replan')
      const relativePath = target.relativePath
      if (!relativePath) throw new Error('Save this Relay contract in the workspace first.')
      const raw = workspaceFile(target.workspacePath, relativePath, 'read')
      const disk = parseRelayMarkdown(raw)
      const previous = disk.contract
      if (!previous || previous.id !== target.contract.id || !target.contract.planning || !canReplanWithFindings(previous)) {
        throw new Error('Replan with Findings requires a plan that has been approved and handed to implementation.')
      }
      if (activeSession?.state === 'working') {
        throw new Error('Finish the active agent turn before collecting findings.')
      }
      await publishState(relativePath)

      let diff: string
      try {
        const result = await collectGitDiff(target.workspacePath, previous.scope, previous.testCommand,
          await testPolicy(target.workspaceId, target.workspacePath), cancelable.signal)
        diff = sanitizeMultilineOutput(result.diffText, 8_000)
      } catch (err) {
        throwIfAborted(cancelable.signal)
        diff = `Unavailable. ${sanitizeUntrustedText(err instanceof Error ? err.message : String(err), 400)}`
      }
      const testRun = await readTestResult(target.workspaceId, target.relativePath, target.contract.id)
      // A workspace may have several contracts. Only attach output referenced by this contract.
      const testOutput = testRun && previous.lastTestStatus.endsWith(` @ ${testRun.ranAt}`)
        ? sanitizeMultilineOutput(testRun.outputExcerpt, 3_000) : ''
      const { review } = previous
      const open = openReviewFindings(review)
      const now = new Date().toISOString()
      const findings = [
        `Captured ${now}`,
        '', 'Previous approved plan', sanitizeMultilineOutput(previous.approvedPlan!.text, 6_000),
        '', `Review verdict: ${review.verdict}`,
        sanitizeMultilineOutput([review.summary, review.evidence].filter(Boolean).join('\n'), 3_000),
        ...open.map(describeReviewFinding),
        '', `Verification (${sanitizeUntrustedText(testOutput && testRun ? testRun.command : previous.testCommand, 240)}): ${sanitizeUntrustedText(previous.lastTestStatus, 200)}`,
        ...(testOutput ? [testOutput] : []),
        '', 'Git evidence collected for replanning', diff
      ].flatMap((part) => part.split('\n')).map((line) => line ? `> ${line}` : '>').join('\n')
      const updated: RelayContract = {
        ...target.contract,
        phase: 'plan',
        fixRound: 0,
        review: { verdict: 'PENDING', summary: '', evidence: '', counterexample: null,
          ...(open.length ? { findings: open, resolvedFindings: review.resolvedFindings ?? [] } : {}) },
        lastTestStatus: 'not run',
        updatedAt: now,
        handoffLog: [...target.contract.handoffLog, `${now} [plan] Returned to planning with implementation findings.`],
        extraSections: [
          ...target.contract.extraSections.filter(({ heading }) => heading !== REPLAN_FINDINGS_HEADING),
          { heading: REPLAN_FINDINGS_HEADING, body: findings }
        ]
      }
      delete updated.approvedPlan
      const markdown = serializeRelayMarkdown(updated, disk.lineEnding)
      // Prepare the response before writing so a development-folder reload cannot interrupt a rescan.
      const { planningProgress: _previousProgress, ...state } = await buildState(relativePath)
      throwIfAborted(cancelable.signal)
      workspaceFile(target.workspacePath, relativePath, 'writeChecked', markdown, hashText(raw))
      lastNotice = 'Findings captured. Run Planning to revise the plan, then approve it before implementing.'
      lastScopeDrift = []
      const nextState: RelayPluginState = {
        ...state,
        contracts: state.contracts.map((entry) => entry.relativePath === relativePath ? summarizeContract(relativePath, updated) : entry),
        activeContract: updated,
        activeRelativePath: relativePath,
        lastTestRun: null,
        scopeDrift: [],
        suggestedCommitMessage: null,
        busy: false,
        lastNotice,
        lastError: null
      }
      orca.panels.post('relay.contractUpdated', { relayId: updated.id, relativePath, contract: updated, rawMarkdown: markdown } as unknown as JsonValue)
      orca.panels.post('relay.stateChanged', nextState as unknown as JsonValue)
      return { ok: true, message: lastNotice, state: nextState, updatedMarkdown: markdown }
    } catch (err) {
      return handleActionError(err, cancelable.signal)
    } finally {
      busy = false
      cancelable.cleanup()
    }
  }

  async function handleUpdateContractConfig(
    input: RelayUpdateContractConfigInput
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    headlessActionContract = null
    lastError = null
    try {
      const target = await resolveTargetContract(input)
      const next = target.contract

      let testCommand = next.testCommand
      if (input.testCommand !== undefined) {
        const parsedCmd = parseTestCommandSpec(input.testCommand)
        if (!parsedCmd.ok) {
          throw new Error(parsedCmd.error)
        }
        testCommand = parsedCmd.spec.display
      }

      let focusedTestCommand = next.focusedTestCommand
      if (input.focusedTestCommand !== undefined) {
        const raw = input.focusedTestCommand.trim()
        const parsed = raw ? parseTestCommandSpec(raw) : null
        if (parsed && !parsed.ok) throw new Error(parsed.error)
        focusedTestCommand = parsed?.ok ? parsed.spec.display : undefined
      }

      const applyRolePatch = async (
        current: RelayContract['implementer'],
        patch?: { harness?: HarnessId; model?: string; effort?: EffortLevel }
      ): Promise<RelayContract['implementer']> => {
        if (!patch) return current
        const nextHarness =
          patch.harness !== undefined ? validateHarnessId(patch.harness, current.harness) : current.harness
        if (nextHarness === 'openrouter' && patch.model && !validateModelId(patch.model, nextHarness)) {
          throw new Error('Invalid OpenRouter model ID.')
        }
        const agy = nextHarness === 'antigravity' ? await resolveWslHarness(target.workspacePath, 'antigravity') : undefined
        const availableModelIds = (await ensureModelsLoaded(nextHarness, agy)).map((m) => m.id)
        const reconciled = reconcileModelAndEffort({
          harness: nextHarness,
          currentModel: patch.harness !== undefined && patch.model === undefined ? '' : current.model,
          currentEffort: current.effort,
          nextModel: patch.model,
          nextEffort: patch.effort,
          availableModelIds
        })
        return {
          harness: nextHarness,
          model: reconciled.model,
          effort: reconciled.effort
        }
      }

      const nextImplementer = await applyRolePatch(next.implementer, input.implementer)
      const nextReviewer = await applyRolePatch(next.reviewer, input.reviewer)

      const updated: RelayContract = {
        ...next,
        implementer: nextImplementer,
        reviewer: nextReviewer,
        implementMode: validateExecutionMode(input.implementMode, next.implementMode, nextImplementer.harness),
        reviewMode: validateExecutionMode(input.reviewMode, next.reviewMode, nextReviewer.harness),
        autoReview:
          input.autoReview !== undefined ? Boolean(input.autoReview) : Boolean(next.autoReview),
        maxFixRounds:
          input.maxFixRounds !== undefined
            ? validateMaxFixRounds(input.maxFixRounds, next.maxFixRounds)
            : next.maxFixRounds,
        testCommand,
        ...(focusedTestCommand ? { focusedTestCommand } : {}),
        ...(testCommand !== next.testCommand ? { lastTestStatus: 'not run' } : {}),
        updatedAt: new Date().toISOString()
      }

      if (!focusedTestCommand) delete updated.focusedTestCommand

      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
      )

      lastNotice = 'Updated Relay agent/test configuration.'
      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
      const state = await publishState(writtenPath)
      return { ok: true, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      const state = await publishState()
      return { ok: false, message: lastError, state }
    }
  }

  async function newContractDefaults(workspacePath: string | null): Promise<Partial<RelayContract>> {
    const settings = await readSettings()
    let planning: RelayContract['planning']
    if (settings.sequentialPlanning) {
      const saved = await getStorageMap<string>(PLANNING_DEFAULTS_KEY)
      planning = Object.keys(saved).length ? parsePlanningConfig(saved) : DEFAULT_PLANNING
    }
    return {
      goal: '',
      scope: [],
      edgeCases: [],
      maxFixRounds: settings.maxFixRounds,
      implementMode: settings.implementMode,
      reviewMode: settings.reviewMode,
      autoReview: settings.autoReviewOnDone,
      testCommand: workspacePath ? detectDefaultTestCommand(workspacePath) : 'npm test',
      implementer: {
        harness: settings.implementerHarness,
        model: settings.implementerModel,
        effort: settings.implementerEffort
      },
      reviewer: {
        harness: settings.reviewerHarness,
        model: settings.reviewerModel,
        effort: settings.reviewerEffort
      },
      ...(planning ? { planning } : {})
    }
  }

  async function handleCreateContract(
    input?: RelayCreateContractInput
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    headlessActionContract = null
    lastError = null
    try {
      const ws = await resolveFocusedWorkspace()
      if (!ws.workspaceId || !ws.workspacePath) {
        throw new Error('Focus a local workspace before creating a Relay Contract.')
      }
      const defaults = await newContractDefaults(ws.workspacePath)
      const previous = await buildState()
      if (previous.workspaceId !== ws.workspaceId) throw new Error('The focused workspace changed. Create the contract again.')
      const activeByWs = await getStorageMap<string>(STORAGE_ACTIVE_CONTRACT_BY_WS)
      const title = sanitizeUntrustedText(input?.title || 'New Relay Task', 120) || 'New Relay Task'
      const slug = validateRelayId(input?.fileName?.replace(/\.relay\.md$/i, '') || title, 'relay-task')
      const existingIds = new Set(previous.contracts.map(({ id }) => id))
      let safeRel: string
      let contract: RelayContract
      let number = 1
      for (;;) {
        const suffix = number === 1 ? '' : `-${number}`
        number += 1
        const id = slug.slice(0, 64 - suffix.length).replace(/-+$/, '') + suffix
        safeRel = `${id}.relay.md`
        const fullPath = path.join(ws.workspacePath, safeRel)
        if (existingIds.has(id) || existsSync(fullPath)) continue
        contract = createDefaultRelayContract({ ...defaults, id, title })
        try {
          workspaceFile(ws.workspacePath, safeRel, 'createExclusive', serializeRelayMarkdown(contract))
          break
        } catch (err) {
          // Another create may claim this name between the existence check and the write.
          if (!existsSync(fullPath)) throw err
        }
      }

      // A contract inside the plugin's own development folder can trigger an Orca reload.
      // Dispatch the selection and open the editor before rescanning or looking up models.
      activeByWs[ws.workspaceId] = safeRel
      void orca.storage.set(STORAGE_ACTIVE_CONTRACT_BY_WS, activeByWs).catch((err) => orca.log(String(err)))
      void orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: safeRel }).catch((err) => orca.log(String(err)))
      lastNotice = `Created ${safeRel}`
      const { planningProgress: _previousPlan, ...rest } = previous
      const state: RelayPluginState = {
        ...rest,
        contracts: [summarizeContract(safeRel, contract), ...previous.contracts],
        activeRelativePath: safeRel,
        activeContract: contract,
        lastTestRun: null,
        lastGitDiffSummary: '',
        scopeDrift: [],
        suggestedCommitMessage: null,
        lastNotice,
        lastError: null
      }
      orca.panels.post('relay.stateChanged', state as unknown as JsonValue)
      return { ok: true, message: lastNotice, state }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      const state = await publishState()
      return { ok: false, message: lastError, state }
    }
  }

  function panelTurn(
    run: typeof handleRunImplement,
    input: RelayContractActionInput | undefined,
    signal: AbortSignal,
    startMessage: string
  ): Promise<RelayCommandResult> {
    if (!input?.background) return run(input, signal)

    // Orca panel requests expire after two minutes. Keep cancellation tied to the caller
    // until the worker acknowledges the turn, then leave the panel's Cancel action in control.
    const startup = new AbortController()
    const abort = () => startup.abort()
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    const detach = () => signal.removeEventListener('abort', abort)
    return new Promise((resolve, reject) => {
      const started = (state: RelayPluginState) => {
        detach()
        resolve({ ok: true, message: startMessage, state })
      }
      run(input, startup.signal, started).finally(detach).then(resolve, reject)
    })
  }

  // --- Register Panel RPC handlers ---

  orca.panels.handle('relay.openRouterUsage', async (_input, { signal }) => {
    const key = await orca.secrets.get(OPENROUTER_SECRET)
    if (!key) return { configured: false, usage: null }
    try {
      return { configured: true, usage: await getOpenRouterUsage(key, signal) }
    } catch (err) {
      return { configured: true, usage: null, error: err instanceof Error ? err.message : 'OpenRouter usage unavailable.' }
    }
  })

  orca.panels.handle('relay.getState', async (input) => {
    return buildState(input?.selectRelativePath, input?.selectRelayId)
  })

  orca.panels.handle('relay.discoverModels', async (input: RelayDiscoverModelsInput, { signal }) => {
    const harness = validateHarnessId(input?.harness, 'antigravity')
    if (harness === 'openrouter') {
      const key = await orca.secrets.get(OPENROUTER_SECRET)
      return { harness, models: key ? await getOpenRouterModels(key, signal) : [] }
    }
    if (harness === 'antigravity') {
      const ws = await resolveFocusedWorkspace()
      const agy = await resolveWslHarness(ws.workspacePath, 'antigravity')
      if (agy) return { harness, models: await ensureModelsLoaded(harness, agy, true, signal) }
    }
    const models = await discoverModelsForHarness(harness, signal)
    modelsCache[harness] = models
    return { harness, models }
  })

  orca.panels.handle('relay.createContract', async (input) => handleCreateContract(input))
  orca.panels.handle('relay.newContractDraft', async () => {
    const ws = await resolveFocusedWorkspace()
    const contract = createDefaultRelayContract({
      ...await newContractDefaults(ws.workspacePath),
      id: `relay-${randomUUID()}`,
      title: 'New Relay Task'
    })
    return { markdown: serializeRelayMarkdown(contract) }
  })

  orca.panels.handle('relay.openContract', async (input) => {
    const ws = await resolveFocusedWorkspace()
    const safeRel = validateRelativeWorkspacePath(input?.relativePath)
    if (!ws.workspaceId || !safeRel) {
      return { ok: false }
    }
    if (!ws.workspacePath) return { ok: false }
    if (!safeRel.toLowerCase().endsWith('.md') || !parseRelayMarkdown(workspaceFile(ws.workspacePath, safeRel, 'read')).isRelayContract) return { ok: false }
    await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: safeRel })
    await publishState(safeRel)
    return { ok: true }
  })

  orca.panels.handle('relay.runTests', async (input, { signal }) =>
    panelTurn(handleRunTests, input, signal, 'Verification in progress.'))
  orca.panels.handle('relay.approveVerification', async (input) => handleApproveVerification(input))
  orca.panels.handle('relay.runPlanning', async (input, { signal }) =>
    panelTurn(handleRunPlanning, input, signal, 'Planning in progress.'))
  orca.panels.handle('relay.approvePlan', async (input) => handleApprovePlan(input))
  orca.panels.handle('relay.runImplement', async (input, { signal }) =>
    panelTurn(handleRunImplement, input, signal, 'Headless Implement in progress.')
  )
  orca.panels.handle('relay.runReview', async (input, { signal }) =>
    panelTurn(handleRunReview, input, signal, 'Review in progress.'))
  orca.panels.handle('relay.captureVerdict', async (input) => handleCaptureVerdict(input))
  orca.panels.handle('relay.convertCounterexampleAndFix', async (input, { signal }) =>
    panelTurn(handleConvertCounterexampleAndFix, input, signal, 'Headless Fix in progress.')
  )
  orca.panels.handle('relay.gateDecision', async (input) => handleGateDecision(input))
  orca.panels.handle('relay.updateContractConfig', async (input) =>
    handleUpdateContractConfig(input)
  )
  orca.panels.handle('relay.cancelAction', async (input) => {
    if (input?.terminalId) {
      const session = activeSession
      const owner = activeSessionContract
      if (activeActionAbort || !session || !owner || session.mode !== 'interactive' ||
          (session.state !== 'working' && session.state !== 'waiting' && session.state !== 'blocked' && !session.awaitingHandoff) ||
          input.terminalId !== session.terminalId || input.workspaceId !== owner.workspaceId ||
          input.relativePath !== owner.relativePath || input.relayId !== owner.relayId ||
          !orca.host.has('terminal.close')) {
        return { ok: false, message: 'Open the matching Orca agent tab to stop it.' }
      }
      const stopped = { ...session, state: 'canceled' as const, awaitingHandoff: false }
      activeSession = stopped
      try {
        await orca.host.call('terminal.close', { terminalId: input.terminalId })
      } catch (err) {
        if (activeSession === stopped) activeSession = session
        return { ok: false, message: sanitizeUntrustedText(err instanceof Error ? err.message : String(err), 400) }
      }
      if (activeSession === stopped) activeSession = { ...stopped, terminalId: null }
      if (session.role !== 'review' && owner.workspacePath) cleanupTurnPromptFile(owner.workspacePath, owner.relayId)
      if (lastInteractiveSession?.session.terminalId === input.terminalId) lastInteractiveSession = null
      lastNotice = 'Stopped the Orca agent tab.'
      await publishState()
      return { ok: true, message: lastNotice }
    }
    if (!activeActionAbort) {
      return { ok: false, message: 'No active command running.' }
    }
    const owner = operation?.owner ?? headlessActionContract
    if (owner && ((input?.workspaceId && input.workspaceId !== owner.workspaceId) ||
        (input?.relativePath && input.relativePath !== owner.relativePath) ||
        (input?.relayId && input.relayId !== owner.relayId))) {
      return { ok: false, message: 'Open the contract that started this background turn to cancel it.' }
    }
    activeActionAbort.abort()
    lastNotice = 'Canceled active Dorca operation.'
    await publishState()
    return { ok: true, message: lastNotice }
  })

  orca.panels.handle('relay.focusSession', async () => {
    if (!activeSession?.terminalId) {
      return { ok: false, message: 'No active interactive terminal session.' }
    }
    if (!orca.host.has('terminal.focus')) {
      return { ok: false, message: 'terminal.focus requires Orca >= 1.4.259.' }
    }
    const res = await orca.host.call('terminal.focus', { terminalId: activeSession.terminalId })
    return { ok: res.focused, message: res.focused ? 'Focused terminal.' : 'Terminal not focused.' }
  })

  // --- Register Commands ---

  orca.commands.register('agentRelay.openPanel', async () => {
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
    } catch {
      // Ignore
    }
    const state = await publishState()
    return state.activeContract
      ? `Dorca: ${state.activeContract.title} (${state.activeContract.phase})`
      : 'Dorca: No active contract'
  })

  orca.commands.register('agentRelay.newContract', async () => {
    const res = await handleCreateContract()
    return res.message
  })

  orca.commands.register('agentRelay.runImplement', async (_args, { signal }) => {
    const res = await panelTurn(handleRunImplement, { background: true }, signal, 'Headless Implement in progress.')
    return res.message
  })

  orca.commands.register('agentRelay.runReview', async (_args, { signal }) => {
    const res = await panelTurn(handleRunReview, { background: true }, signal, 'Review in progress.')
    return res.message
  })

  orca.commands.register('agentRelay.fixCounterexample', async (_args, { signal }) => {
    const res = await panelTurn(handleConvertCounterexampleAndFix, { background: true }, signal, 'Headless Fix in progress.')
    return res.message
  })

  orca.commands.register('agentRelay.accept', async () => {
    const res = await handleGateDecision({ decision: 'accept' })
    return res.message
  })

  // --- Register Events ---

  orca.events.on('workspace.changed', ({ context }) => {
    // Orca also sends workspace.changed when a terminal's status or title changes.
    const key = JSON.stringify([context?.workspaceId, context?.displayName, context?.branch])
    if (workspaceContextKey === key) return
    workspaceContextKey = key
    latestView = null
    lastScopeDrift = []
    scheduleRefresh('workspace')
  })

  const completingTerminals = new Set<string>()
  function scheduleCompletion() {
    if (!pendingCompletion || activeActionAbort) return
    const completion = pendingCompletion
    const { session, terminalId, owner } = completion
    if (completingTerminals.has(terminalId)) return
    pendingCompletion = null
    completingTerminals.add(terminalId)
    setTimeout(() => {
      void finishInteractiveSession(session, terminalId, owner)
        .catch(error => orca.log('Dorca could not complete the interactive handoff: ' + String(error)))
        .finally(() => {
          completingTerminals.delete(terminalId)
          scheduleCompletion()
        })
    }, 0)
  }

  async function finishInteractiveSession(session: ActiveSessionInfo, terminalId: string, owner: TurnContract) {
    const stillDone = () => activeSession?.terminalId === terminalId &&
      activeSession.startedAt === session.startedAt && activeSession.state === 'done'
    if (!stillDone() || busy || activeActionAbort) return
    if (session.role === 'review') {
      if (!orca.host.has('terminal.read')) return
      // A done event can arrive before the TUI has finished painting its answer.
      for (const delay of [0, 300, 1000, 2500, 5000]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay))
        if (!stillDone() || busy || activeActionAbort) return
        const result = await orca.host.call('terminal.read', { terminalId, maxLines: 500 })
        const verdict = parseTerminalReviewVerdict(result.lines)
        if (verdict && stillDone() && owner.workspacePath) {
          await handleCaptureVerdict({ ...owner, verdict }, {
            workspaceId: owner.workspaceId, workspacePath: owner.workspacePath, stillCurrent: stillDone
          })
          return
        }
      }
    } else if (!autoReviewedTerminals.has(terminalId)) {
      if (!owner.workspacePath || !await writerHandedOff(owner.workspacePath, owner.relayId)) return
      if (!stillDone()) return
      activeSession = { ...session, awaitingHandoff: false }
      lastInteractiveSession = { session: activeSession, owner }
      scheduleRefresh('session')
      const { contract } = await resolveTargetContract(owner)
      if (stillDone() && !busy && !activeActionAbort && contract.autoReview &&
          (contract.phase === 'implement' || contract.phase === 'fix')) {
        autoReviewedTerminals.add(terminalId)
        await handleRunReview(owner)
      }
    }
  }

  orca.events.on('agent.status.changed', (payload) => {
    const terminalId = payload.terminalId
    const main = payload.mainAgent
    const state = main?.state === 'done' && main.outcome && main.outcome !== 'success' && main.outcome !== 'unconfirmed'
      ? 'blocked' : main?.state ?? payload.state
    if (terminalId && terminalId === verifyingWriter && state !== 'done') {
      autoReviewedTerminals.delete(terminalId)
      activeActionAbort?.abort()
    }
    if (!terminalId || activeSession?.terminalId !== terminalId || activeSession.state === 'canceled') return
    const sessionId = payload.sessionId || activeSession.sessionId
    if (activeSession.state === state && activeSession.sessionId === sessionId) {
      if (state === 'done' && activeSession.awaitingHandoff && activeSessionContract && !autoReviewedTerminals.has(terminalId)) {
        pendingCompletion = { session: activeSession, terminalId, owner: activeSessionContract }
        scheduleCompletion()
      }
      return
    }

    activeSession = { ...activeSession, sessionId, state, awaitingHandoff: activeSession.role !== 'review' && state === 'done' }
    const session = activeSession
    const owner = activeSessionContract
    if (session.mode === 'interactive' && owner) {
      lastInteractiveSession = { session, owner }
      if (session.role === 'review') reviewerTerminals.add(terminalId)
      if (session.state === 'done') {
        pendingCompletion = { session, terminalId, owner }
        scheduleCompletion()
      }
    }
    scheduleRefresh('session')
  })

  // --- Register Hooks (synchronous fast path before any await) ---

  orca.hooks.on('agent.launch.before', (event, next) => {
    if (
      !pendingLaunch ||
      Date.now() - pendingLaunch.createdAt > 15_000 ||
      event.agent !== pendingLaunch.agent ||
      (event.workspaceId && event.workspaceId !== pendingLaunch.workspaceId &&
        event.workspaceId !== pendingLaunch.terminalWorkspaceId)
    ) {
      return next(event)
    }

    const launchMeta = pendingLaunch
    pendingLaunch = null

    if (launchMeta.role === 'review' && event.terminalId) {
      reviewerTerminals.add(event.terminalId)
    }

    if (launchMeta.hookCommandFlags.length === 0) {
      return next(event)
    }

    return next({
      ...event,
      command: applyInteractiveLaunchFlags(event.command, launchMeta)
    })
  })

  orca.hooks.on('agent.tool.before', (event, next) => {
    const isTrackedReviewer =
      (event.terminalId && reviewerTerminals.has(event.terminalId)) ||
      (activeSession?.role === 'review' && activeSession.harness !== 'openrouter' &&
        activeSession.state === 'working' &&
        (!activeSession.terminalId || activeSession.terminalId === event.terminalId))

    if (isTrackedReviewer && isMutatingAgentToolCall(event.tool, event.input)) {
      return {
        deny: `Dorca Read-Only Reviewer session blocked mutating tool "${event.tool}". Return a JSON counterexample instead of editing files.`
      }
    }
    return next(event)
  })

  // Register hooks and report ready before probing harnesses or reading the workspace.
  scheduleRefresh('workspace')
}
