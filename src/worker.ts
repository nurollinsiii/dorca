import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, lstatSync } from 'node:fs'
import { getOpenRouterModels, getOpenRouterUsage, runOpenRouterTurn } from './openrouter'
import { workspaceFile } from './workspace-files'
import { runIsolatedTests, runIsolatedCommand, type TestPolicy } from './test-sandbox'
import os from 'node:os'
import path from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  buildCliEnv,
  buildHeadlessInvocation,
  buildInteractiveLaunchPlan,
  buildTurnPromptFileContent,
  detectInstalledHarnesses,
  discoverModelsForHarness,
  parseReviewVerdictOutput,
  type HarnessInfo,
  type ModelOption,
  type RelayTurnRole
} from './harnesses'
import { OPENROUTER_SECRET } from './protocol'
import type {
  ActiveSessionInfo,
  ContractFileSummary,
  RelayCaptureVerdictInput,
  RelayCommandResult,
  RelayContractActionInput,
  RelayCreateContractInput,
  RelayDiscoverModelsInput,
  RelayGateDecisionInput,
  RelayPluginState,
  RelayRunPlanningInput,
  RelayUpdateContractConfigInput,
  TestRunResult
} from './protocol'
import {
  PLANNING_OUTPUT_SCHEMA,
  PLANNING_DEFAULTS_KEY,
  REPLAN_FINDINGS_HEADING,
  canReplanWithFindings,
  getPlanningSteps,
  buildPlanningPrompt,
  parsePlanningOutput,
  parsePlanningConfig,
  planningBrief,
  type PlanningAgent,
  type PlanningContribution,
  type PlanningProgress
} from './planning'
import {
  buildSuggestedCommitMessage,
  convertCounterexampleToEdgeCase,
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
  currentAgent?: PlanningAgent
  startedAt?: number
  error?: string
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function planFingerprint(contract: RelayContract, text: string): string {
  return hashText(JSON.stringify([planningBrief(contract), text]))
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
export function scanWorkspaceRelayFiles(workspacePath: string): {
  relativePath: string
  contract: RelayContract
}[] {
  if (!workspacePath || !existsSync(workspacePath)) return []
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
  const visit = (dir: string, depth: number) => {
    if (candidates >= 40 || depth > 2) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (candidates >= 40) return
      const full = path.join(dir, name)
      let st
      try {
        st = lstatSync(full)
        if (st.isSymbolicLink()) continue
      } catch {
        continue
      }
      if (st.isDirectory()) {
        const isPluginTemplateDir =
          name === 'templates' && existsSync(path.join(dir, 'orca-plugin.json'))
        if (!skipDirs.has(name) && !isPluginTemplateDir) {
          visit(full, depth + 1)
        }
        continue
      }
      if (!st.isFile() || !name.toLowerCase().endsWith('.relay.md')) continue
      if (st.size > 8 * 1024 * 1024) continue
      candidates++
      try {
        const raw = workspaceFile(workspacePath, path.relative(workspacePath, full).split(path.sep).join('/'), 'read')
        const parsed = parseRelayMarkdown(raw)
        if (parsed.isRelayContract && parsed.contract) {
          const rel = path.relative(workspacePath, full).replace(/\\/g, '/')
          results.push({ relativePath: rel, contract: parsed.contract })
        }
      } catch {
        // Ignore unreadable files
      }
    }
  }

  visit(workspacePath, 0)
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
  let cachedHarnesses: HarnessInfo[] = detectInstalledHarnesses()
  const modelsCache: Partial<Record<HarnessId, ModelOption[]>> = {}
  const refreshingModels = new Set<HarnessId>()
  let activeSession: ActiveSessionInfo | null = null
  let activeSessionContract: { workspaceId: string; relayId: string; relativePath: string } | null = null
  let lastInteractiveSession: ActiveSessionInfo | null = null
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

  function beginCancelableSignal(external?: AbortSignal): {
    signal: AbortSignal
    cleanup: () => void
  } {
    const controller = new AbortController()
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
        if (activeActionAbort === controller) activeActionAbort = null
      }
    }
  }

  async function actionInProgress(): Promise<RelayCommandResult> {
    return { ok: false, message: 'A Relay action is already running.', state: await buildState() }
  }

  async function handleActionError(
    err: unknown,
    signal: AbortSignal
  ): Promise<RelayCommandResult> {
    busy = false
    if (err instanceof RelayCanceledError || signal.aborted) {
      pendingLaunch = null
      if (activeSession?.state === 'working' && activeSession.mode === 'headless') {
        activeSession = { ...activeSession, state: 'blocked' }
      }
      lastError = null
      lastNotice = 'Canceled active Dorca operation.'
      const state = await publishState()
      return { ok: false, message: lastNotice, state }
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
        void publishState()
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

  async function ensureModelsLoaded(harness: HarnessId, force = false): Promise<ModelOption[]> {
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
    return {
      brief: run.brief,
      status: running ? 'running' : complete ? 'ready' : 'paused',
      contributions: run.contributions,
      totalTurns: run.totalTurns,
      ...(!complete && run.currentAgent ? { currentAgent: run.currentAgent } : {}),
      ...(running && run.startedAt ? { startedAt: run.startedAt } : {}),
      ...(run.error ? { error: run.error } : {})
    }
  }

  async function buildState(selectRelativePath?: string, selectRelayId?: string): Promise<RelayPluginState> {
    cachedHarnesses = detectInstalledHarnesses()
    const ws = await resolveFocusedWorkspace()
    const scanned = ws.workspacePath ? scanWorkspaceRelayFiles(ws.workspacePath) : []

    const activeByWs = await getStorageMap<string>(STORAGE_ACTIVE_CONTRACT_BY_WS)
    const testByWs = await getStorageMap<TestRunResult>(STORAGE_LAST_TEST_BY_WS)

    const selected = selectRelativePath
      ? scanned.find((entry) => entry.relativePath === selectRelativePath)
      : selectRelayId ? scanned.find((entry) => entry.contract.id === selectRelayId) : undefined
    let activeRel: string | null = null
    if (selected) {
      activeRel = selected.relativePath
      if (ws.workspaceId) {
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
    await ensureModelsLoaded('antigravity')
    if (activeEntry) {
      await ensureModelsLoaded(activeEntry.contract.implementer.harness)
      await ensureModelsLoaded(activeEntry.contract.reviewer.harness)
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
    const state: RelayPluginState = {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      workspacePath: ws.workspacePath,
      branch: ws.branch,
      contracts,
      activeRelativePath: activeRel,
      activeContract: activeEntry?.contract ?? null,
      harnesses: cachedHarnesses,
      modelsByHarness: { ...modelsCache },
      activeSession,
      resumableSession: lastInteractiveSession,
      lastTestRun: ws.workspaceId ? testByWs[ws.workspaceId] ?? null : null,
      lastGitDiffSummary,
      scopeDrift: lastScopeDrift,
      ...(planningProgress ? { planningProgress } : {}),
      suggestedCommitMessage:
        activeEntry?.contract &&
        (activeEntry.contract.phase === 'accepted' || activeEntry.contract.review.verdict === 'PASS')
          ? buildSuggestedCommitMessage(activeEntry.contract)
          : null,
      busy,
      lastNotice,
      lastError: lastError ?? fixError
    }

    const sb = statusBarForState(state.activeContract, activeSession)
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

    return state
  }

  async function publishState(selectRelativePath?: string): Promise<RelayPluginState> {
    const state = await buildState(selectRelativePath)
    orca.panels.post('relay.stateChanged', state as unknown as JsonValue)
    return state
  }

  /**
   * Resolves the exact target contract using explicit editor input (`relayId` / `contract` /
   * `relativePath`) so multiple `.relay.md` files never get mixed up.
   */
  async function resolveTargetContract(input?: RelayContractActionInput): Promise<{
    workspaceId: string
    workspacePath: string
    relativePath: string | null
    contract: RelayContract
    diskContract: RelayContract | null
  }> {
    const ws = await resolveFocusedWorkspace()
    if (!ws.workspaceId || !ws.workspacePath) {
      throw new Error('No focused local workspace with a repository path.')
    }
    if (input?.workspaceId && input.workspaceId !== ws.workspaceId) {
      throw new Error('The agent session belongs to a different workspace.')
    }

    const scanned = scanWorkspaceRelayFiles(ws.workspacePath)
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

    if (matchedRel) {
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

  function persistContractToDisk(workspacePath: string, relativePath: string | null, contract: RelayContract) {
    const doc = contractDocument(relativePath, contract)
    workspaceFile(workspacePath, doc.writtenPath, 'write', doc.markdown)
    return doc
  }

  function writeTurnPromptFile(
    workspacePath: string,
    contractId: string,
    content: string
  ): string {
    workspaceFile(workspacePath, '.orca/relay/.gitignore', 'create', '*\n')
    const relPath = `.orca/relay/${validateRelayId(contractId)}.turn.md`
    workspaceFile(workspacePath, relPath, 'write', content)
    return relPath
  }

  function cleanupTurnPromptFile(workspacePath: string, contractId: string): void {
    workspaceFile(workspacePath, `.orca/relay/${validateRelayId(contractId)}.turn.md`, 'remove')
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
      const goalError = validateContractForImplement(contract).errors.find((error) => error.startsWith('Goal'))
      if (goalError) throw new Error('Describe your goal before running planning.')
      if (isPlanApproved(contract)) throw new Error('This plan is already approved.')

      const key = planningStorageKey(target.workspaceId, relativePath, contract.id)
      const brief = planningBrief(contract)
      const diskBrief = planningBrief(disk.contract!)
      const saved = await readPlanningRun(key)
      const prev = saved?.brief === brief && (diskBrief === saved.initialDiskBrief || diskBrief === brief)
        ? saved : null
      const feedback = typeof input?.feedback === 'string' ? sanitizeMultilineOutput(input.feedback, 4_000).trim() : ''
      if (feedback && (!prev || prev.contributions.length !== prev.totalTurns)) {
        throw new Error('Finish the current planning sequence before adding refinement feedback.')
      }
      if (prev && prev.contributions.length === prev.totalTurns && !feedback) {
        throw new Error('Review the proposed plan, then approve it or enter feedback to refine it.')
      }
      const planning = contract.planning!
      const initialSteps = getPlanningSteps(planning)
      const refinementSteps = getPlanningSteps(planning, true)
      const stepAt = (index: number) =>
        initialSteps[index] ?? refinementSteps[(index - initialSteps.length) % refinementSteps.length]!
      checkpoint = {
        brief,
        initialDiskBrief: diskBrief,
        contributions: prev?.contributions ?? [],
        totalTurns: prev ? prev.totalTurns + (feedback ? refinementSteps.length : 0) : initialSteps.length,
        feedback: feedback || prev?.feedback || ''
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
        checkpoint.startedAt = turnStartedAt
        await orca.storage.set(key, checkpoint as unknown as JsonValue)
        const progress = await publishState(relativePath)
        if (index === (prev?.contributions.length ?? 0)) started?.(progress)
        throwIfAborted(cancelable.signal)

        const invocation = buildHeadlessInvocation({
          ...agent, role: 'plan', turnFileRelPath: turnFile, outputSchemaPath: schemaFile
        })
        const context = `Planning turn ${index + 1} (${agent.harness}, ${agent.model || 'harness default'}, ${agent.effort})`
        if ('error' in invocation) throw new Error(`${context}: ${invocation.error}`)
        const prompt = buildPlanningPrompt(contract, step, checkpoint.contributions, checkpoint.feedback)
        workspaceFile(target.workspacePath, turnFile, 'write', prompt)
        const output = await runCommandExecFile(invocation.executable.command, invocation.args,
          target.workspacePath, 600_000, cancelable.signal)
        throwIfAborted(cancelable.signal)
        const notes = output.exitCode === 0 ? parsePlanningOutput(output.stdout) : null
        if (!notes) {
          const detail = output.timedOut ? 'Timed out after 10 minutes.' :
            output.exitCode === 0 ? 'The agent did not return a usable planning response.' :
              sanitizeUntrustedText(output.stderr || output.stdout, 1800) || `Exited with code ${output.exitCode}.`
          throw new Error(`${context}: ${detail}`)
        }
        checkpoint.contributions = [...checkpoint.contributions, { agent, notes, elapsedMs: Date.now() - turnStartedAt }]
        if (checkpoint.contributions.length < checkpoint.totalTurns) {
          checkpoint.currentAgent = planning[stepAt(checkpoint.contributions.length).slot]
        }
        await orca.storage.set(key, checkpoint as unknown as JsonValue)

        const current = parseRelayMarkdown(workspaceFile(target.workspacePath, relativePath, 'read')).contract
        if (!current || current.id !== contract.id || current.phase !== 'plan' ||
            ![brief, diskBrief].includes(planningBrief(current))) {
          throw new Error('The contract changed during planning. Run planning again with the current brief.')
        }
      }
    } catch (err) {
      failure = cancelable.signal.aborted ? 'Planning stopped. Completed turns were kept.' :
        sanitizeUntrustedText(err instanceof Error ? err.message : String(err), 2200)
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
    lastNotice = failure ? null : 'Planning complete. Read the proposed plan, then approve it or request a refinement.'
    return { ok: !failure, message: failure ?? lastNotice!, state: await publishState(selectedPath) }
  }

  async function handleApprovePlan(input: RelayContractActionInput): Promise<RelayCommandResult> {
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
      const text = run.contributions.at(-1)!.notes
      const now = new Date().toISOString()
      const approved: RelayContract = {
        ...contract, updatedAt: now,
        approvedPlan: { fingerprint: planFingerprint(contract, text), text },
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

  const DIFF_EXCLUDE_PATHSPECS = [
    '--',
    '.',
    ':(exclude)package-lock.json',
    ':(exclude)pnpm-lock.yaml',
    ':(exclude)yarn.lock',
    ':(exclude)bun.lockb',
    ':(exclude)bun.lock',
    ':(exclude)composer.lock',
    ':(exclude)Cargo.lock',
    ':(exclude)poetry.lock',
    ':(exclude)uv.lock',
    ':(exclude)dist/**',
    ':(exclude).orca/**',
    ...[...CREDENTIAL_PATH_NAMES, '.env.*'].flatMap((name) => [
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
    const collect = async (args: string[]) => {
      const result = customExecRunnerForTests
        ? await customExecRunnerForTests('git', args, workspacePath, 10_000, signal)
        : await runIsolatedCommand(workspacePath, testCommand, policy, signal, args)
      if (result.exitCode !== 0) throw new Error('Unable to collect isolated Git evidence: ' + sanitizeUntrustedText(result.stderr, 400))
      return result
    }
    const statusRes = await collect(['status', '--short', '--ignore-submodules=all'])
    const diffFlags = ['--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', ...DIFF_EXCLUDE_PATHSPECS]
    const statRes = await collect(['diff', '--stat', ...diffFlags])
    const unstagedRes = await collect(['diff', ...diffFlags])
    const stagedRes = await collect(['diff', '--cached', ...diffFlags])

    const changedFiles: string[] = []
    if (statusRes.stdout.trim()) {
      for (const line of statusRes.stdout.split('\n')) {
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
    if (statusRes.stdout.trim()) {
      parts.push(`# git status --short\n${statusRes.stdout.trim()}`)
      const driftTag = scopeDriftFiles.length > 0 ? ` (${scopeDriftFiles.length} out-of-scope)` : ''
      lastGitDiffSummary = `${changedFiles.length || statusRes.stdout.trim().split('\n').length} changed file(s)${driftTag}`
    } else {
      lastGitDiffSummary = 'clean working tree'
    }
    if (statRes.stdout.trim()) {
      parts.push(`# git diff --stat\n${statRes.stdout.trim()}`)
    }
    if (stagedRes.stdout.trim()) {
      parts.push(`# Staged Diff (excluding lockfiles/dist)\n${stagedRes.stdout.trim()}`)
    }
    if (unstagedRes.stdout.trim()) {
      parts.push(`# Unstaged Diff (excluding lockfiles/dist)\n${unstagedRes.stdout.trim()}`)
    }
    return {
      diffText: parts.join('\n\n') || '(working tree has no git diff)',
      scopeDriftFiles
    }
  }

  async function testPolicy(): Promise<TestPolicy> {
    const settings = await orca.settings.get()
    return {
      docker: String(settings.testDockerExecutable ?? ''),
      image: String(settings.testImageId ?? ''),
      command: String(settings.approvedTestCommand ?? ''),
      gitCommonDir: String(settings.approvedGitCommonDir ?? '')
    }
  }

  async function executeTests(
    workspaceId: string,
    workspacePath: string,
    rawTestCommand: string,
    signal?: AbortSignal
  ): Promise<TestRunResult> {
    const parsed = parseTestCommandSpec(rawTestCommand)
    if (!parsed.ok) {
      throw new Error(parsed.error)
    }
    const run = testRunnerForTests ?? runIsolatedTests
    const output = await run(workspacePath, rawTestCommand, await testPolicy(), signal)
    throwIfAborted(signal)
    const combined = sanitizeMultilineOutput(
      [output.stdout, output.stderr].filter(Boolean).join('\n'),
      12_000
    )
    const result: TestRunResult = {
      ranAt: new Date().toISOString(),
      command: parsed.spec.display,
      exitCode: output.exitCode,
      passed: output.exitCode === 0 && !output.timedOut,
      outputExcerpt: combined || (output.exitCode === 0 ? 'Tests passed (no output).' : 'Tests failed.')
    }

    const testByWs = await getStorageMap<TestRunResult>(STORAGE_LAST_TEST_BY_WS)
    testByWs[workspaceId] = result
    await orca.storage.set(STORAGE_LAST_TEST_BY_WS, testByWs as unknown as JsonValue)
    return result
  }

  async function launchInteractiveTurn(options: {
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
      workspaceId: options.workspaceId,
      relayId: options.relayId,
      relativePath: options.relativePath
    }
    lastInteractiveSession = activeSession

    return { terminalId, warning: null }
  }

  async function applyReviewVerdict(options: {
    workspacePath: string
    relativePath: string | null
    contract: RelayContract
    verdict: ReviewVerdict
  }): Promise<{ contract: RelayContract; markdown: string }> {
    const nextPhase: RelayPhase =
      options.verdict.verdict === 'PASS'
        ? 'gate'
        : options.contract.fixRound >= options.contract.maxFixRounds
          ? 'gate'
          : 'review'

    const updated: RelayContract = {
      ...options.contract,
      phase: nextPhase,
      updatedAt: new Date().toISOString(),
      review: options.verdict,
      handoffLog: [
        ...options.contract.handoffLog,
        `${new Date().toISOString()} [review] Verdict ${options.verdict.verdict}: ${options.verdict.summary}`
      ]
    }
    const { writtenPath, markdown } = persistContractToDisk(
      options.workspacePath,
      options.relativePath,
      updated
    )
    orca.panels.post('relay.contractUpdated', {
      relayId: updated.id,
      relativePath: writtenPath,
      contract: updated,
      rawMarkdown: markdown
    } as unknown as JsonValue)

    try {
      await orca.host.call('notifications.show', {
        title: `Dorca: Review ${options.verdict.verdict}`,
        body: options.verdict.summary
      })
    } catch {
      // Ignore notification errors in headless tests
    }

    return { contract: updated, markdown }
  }

  // --- Handlers ---

  async function handleRunTests(
    input?: RelayContractActionInput,
    signal?: AbortSignal
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      const testRun = await executeTests(
        target.workspaceId,
        target.workspacePath,
        target.contract.testCommand,
        cancelable.signal
      )
      const updated: RelayContract = {
        ...target.contract,
        lastTestStatus: `${testRun.passed ? 'PASS' : 'FAIL'} (exit ${testRun.exitCode ?? '?'}) @ ${testRun.ranAt}`,
        updatedAt: new Date().toISOString()
      }
      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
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
    activeSession = {
      role, harness: config.harness, model: config.model, mode: 'headless',
      terminalId: null, sessionId: null, state: 'working', startedAt: Date.now()
    }
    await publishState(contractPath)
    try {
      let output: ExecCommandOutput
      if (key !== null) {
        const stdout = await runOpenRouterTurn({
          key, model: config.model, review: role === 'review', prompt, workspacePath, contractPath, signal
        })
        output = { stdout, stderr: '', exitCode: 0 }
      } else {
        const inv = buildHeadlessInvocation({ ...config, role, turnFileRelPath, customCommandTemplate })
        if ('error' in inv) throw new Error(inv.error)
        output = await runCommandExecFile(inv.executable.command, inv.args, workspacePath, 180_000, signal)
      }
      activeSession = { ...activeSession, state: output.exitCode === 0 ? 'done' : 'blocked' }
      return output
    } catch (err) {
      activeSession = { ...activeSession, state: 'blocked' }
      throw err
    }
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
      if (key && started) started(await publishState(target.relativePath ?? undefined))
      const updated: RelayContract = {
        ...target.contract,
        phase: 'implement',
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
      const turnFileRelPath = writeTurnPromptFile(target.workspacePath, updated.id, turnPrompt)

      if (updated.implementMode === 'headless') {
        const out = await runHeadlessTurn({
          role: 'implement', config: updated.implementer, key, prompt: turnPrompt,
          turnFileRelPath, workspacePath: target.workspacePath, contractPath: writtenPath,
          customCommandTemplate: settings.customCommandTemplate, signal: cancelable.signal
        })
        if (out.exitCode !== 0) {
          throw new Error(
            sanitizeUntrustedText(out.stderr || out.stdout || 'Headless implement failed.', 300)
          )
        }
        lastNotice = `Headless Implement finished (${updated.implementer.model || updated.implementer.harness}). ${key ? out.stdout + ' ' : ''}Ready for Review.`
      } else {
        const launch = await launchInteractiveTurn({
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
    started?: (state: RelayPluginState) => void
  ): Promise<RelayCommandResult> {
    if (activeActionAbort) return actionInProgress()
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      if (target.diskContract?.phase === 'plan' && (target.contract.planning || target.diskContract.planning)) {
        throw new Error('Run Implement before reviewing code changes.')
      }
      if (!supportsReadOnlyReview(target.contract.reviewer.harness)) {
        throw new Error('Choose Antigravity, Claude Code, Codex, Gemini CLI, or OpenRouter for Read-Only Review.')
      }
      const settings = await readSettings()
      const key = await openRouterKey(target.contract.reviewer)
      throwIfAborted(cancelable.signal)
      if (key && started) started(await publishState(target.relativePath ?? undefined))

      // 1. Gather real git diff (without noisy lockfiles) + run real tests first
      const { diffText: gitDiff, scopeDriftFiles } = await collectGitDiff(
        target.workspacePath,
        target.contract.scope,
        target.contract.testCommand,
        await testPolicy(),
        cancelable.signal
      )
      throwIfAborted(cancelable.signal)
      const testRun = await executeTests(
        target.workspaceId,
        target.workspacePath,
        target.contract.testCommand,
        cancelable.signal
      )
      throwIfAborted(cancelable.signal)

      const reviewingContract: RelayContract = {
        ...target.contract,
        phase: 'review',
        lastTestStatus: `${testRun.passed ? 'PASS' : 'FAIL'} (exit ${testRun.exitCode ?? '?'}) @ ${testRun.ranAt}`,
        updatedAt: new Date().toISOString()
      }
      // The contract can live inside the watched development plugin folder. Save the headless
      // verdict and test status together so a reload cannot stop the reviewer mid-turn.
      const { writtenPath, markdown } =
        reviewingContract.reviewMode === 'headless'
          ? contractDocument(target.relativePath, reviewingContract)
          : persistContractToDisk(target.workspacePath, target.relativePath, reviewingContract)

      const turnPrompt = buildTurnPromptFileContent({
        role: 'review',
        contract: reviewingContract,
        contractRelativePath: writtenPath,
        gitDiff,
        scopeDriftFiles,
        testExitCode: testRun.exitCode,
        testOutput: testRun.outputExcerpt
      })
      const turnFileRelPath = writeTurnPromptFile(
        target.workspacePath,
        reviewingContract.id,
        turnPrompt
      )

      if (reviewingContract.reviewMode === 'headless') {
        const out = await runHeadlessTurn({
          role: 'review', config: reviewingContract.reviewer, key, prompt: turnPrompt,
          turnFileRelPath, workspacePath: target.workspacePath, contractPath: writtenPath,
          customCommandTemplate: settings.customCommandTemplate, signal: cancelable.signal
        })
        const parsedVerdict = out.exitCode === 0 && !out.timedOut ? parseReviewVerdictOutput(out.stdout) : null
        if (!parsedVerdict) {
          if (activeSession) activeSession = { ...activeSession, state: 'blocked' }
          throw new Error(
            `Reviewer did not return valid verdict JSON (exit ${out.exitCode ?? '?'}). Output: ${sanitizeUntrustedText(out.stdout || out.stderr, 220)}`
          )
        }

        const applied = await applyReviewVerdict({
          workspacePath: target.workspacePath,
          relativePath: writtenPath,
          contract: reviewingContract,
          verdict: parsedVerdict
        })
        lastNotice = `Headless Review verdict: ${parsedVerdict.verdict}.`
        busy = false
        const state = await publishState(writtenPath)
        return {
          ok: true,
          message: lastNotice,
          state,
          updatedMarkdown: applied.markdown
        }
      }

      // Interactive Read-Only Review Tab
      const launch = await launchInteractiveTurn({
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
      lastNotice = `Launched Read-Only Reviewer tab (${reviewingContract.reviewer.harness} / ${reviewingContract.reviewer.model || 'default'}). Click "Capture Verdict" when done.`
      orca.panels.post('relay.contractUpdated', {
        relayId: reviewingContract.id,
        relativePath: writtenPath,
        contract: reviewingContract,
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

  async function handleCaptureVerdict(
    input?: RelayCaptureVerdictInput
  ): Promise<RelayCommandResult> {
    lastError = null
    try {
      const target = await resolveTargetContract(input)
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
        verdict = parseReviewVerdictOutput(readRes.lines.join('\n'))
      }

      if (!verdict) {
        throw new Error(
          'Could not find a valid Reviewer JSON verdict. Ensure the Reviewer printed <<<AGENT_RELAY_VERDICT_JSON ... >>> or paste the JSON.'
        )
      }

      const applied = await applyReviewVerdict({
        workspacePath: target.workspacePath,
        relativePath: target.relativePath,
        contract: target.contract,
        verdict
      })
      lastNotice = `Captured Review verdict: ${verdict.verdict}.`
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
      await requireApprovedPlan(target)
      const updated = convertCounterexampleToEdgeCase(target.contract)
      if (updated.planning && updated.approvedPlan) {
        updated.approvedPlan = {
          ...updated.approvedPlan,
          fingerprint: planFingerprint(updated, updated.approvedPlan.text)
        }
      }
      const settings = await readSettings()
      const key = await openRouterKey(target.contract.implementer)
      throwIfAborted(cancelable.signal)
      if (key && started) started(await publishState(target.relativePath ?? undefined))

      // Record the attempt outside the contract so it survives a worker reload without using a round.
      const { writtenPath, markdown } = contractDocument(target.relativePath, updated)
      const turnPrompt = buildTurnPromptFileContent({
        role: 'fix',
        contract: updated,
        contractRelativePath: writtenPath
      })
      const turnFileRelPath = writeTurnPromptFile(target.workspacePath, updated.id, turnPrompt)

      fixAttempts = await getStorageMap<FixAttempt>(STORAGE_FIX_ATTEMPT_BY_WS)
      attempt = {
        relativePath: writtenPath,
        contractUpdatedAt: target.contract.updatedAt,
        round: updated.fixRound
      }
      fixAttempts[target.workspaceId] = attempt
      await orca.storage.set(STORAGE_FIX_ATTEMPT_BY_WS, fixAttempts as unknown as JsonValue)

      if (updated.implementMode === 'headless') {
        const out = await runHeadlessTurn({
          role: 'fix', config: updated.implementer, key, prompt: turnPrompt,
          turnFileRelPath, workspacePath: target.workspacePath, contractPath: writtenPath,
          customCommandTemplate: settings.customCommandTemplate, signal: cancelable.signal
        })
        if (out.exitCode !== 0) {
          throw new Error(sanitizeUntrustedText(out.stderr || out.stdout || 'Fix run failed.', 260))
        }
        lastNotice = `Fix round ${updated.fixRound}/${updated.maxFixRounds} completed (headless). Re-run Review.`
      } else {
        const launch = await launchInteractiveTurn({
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
        lastNotice = `Converted counterexample to test target & launched Fix round ${updated.fixRound}/${updated.maxFixRounds}.`
      }

      workspaceFile(target.workspacePath, writtenPath, 'write', markdown)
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
    lastError = null
    try {
      const target = await resolveTargetContract(input)
      if (input.decision === 'resumeSession') {
        const targetSession =
          activeSession?.sessionId || activeSession?.terminalId
            ? activeSession
            : lastInteractiveSession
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
          await testPolicy(), cancelable.signal)
        diff = sanitizeMultilineOutput(result.diffText, 8_000)
      } catch (err) {
        throwIfAborted(cancelable.signal)
        diff = `Unavailable. ${sanitizeUntrustedText(err instanceof Error ? err.message : String(err), 400)}`
      }
      const testRun = (await getStorageMap<TestRunResult>(STORAGE_LAST_TEST_BY_WS))[target.workspaceId]
      // A workspace may have several contracts. Only attach output referenced by this contract.
      const testOutput = testRun && previous.lastTestStatus.endsWith(` @ ${testRun.ranAt}`)
        ? sanitizeMultilineOutput(testRun.outputExcerpt, 3_000) : ''
      const { review } = previous
      const counterexample = review.counterexample
      const now = new Date().toISOString()
      const findings = [
        `Captured ${now}`,
        '', 'Previous approved plan', sanitizeMultilineOutput(previous.approvedPlan!.text, 6_000),
        '', `Review verdict: ${review.verdict}`,
        sanitizeMultilineOutput([review.summary, review.evidence].filter(Boolean).join('\n'), 3_000),
        ...(counterexample ? [
          `Input: ${sanitizeUntrustedText(counterexample.input, 600)}`,
          `Expected: ${sanitizeUntrustedText(counterexample.expected, 600)}`,
          `Actual: ${sanitizeUntrustedText(counterexample.actual, 600)}`,
          `File: ${sanitizeUntrustedText(counterexample.fileHint, 200)}`
        ] : []),
        '', `Verification (${sanitizeUntrustedText(previous.testCommand, 240)}): ${sanitizeUntrustedText(previous.lastTestStatus, 200)}`,
        ...(testOutput ? [testOutput] : []),
        '', 'Git evidence collected for replanning', diff
      ].flatMap((part) => part.split('\n')).map((line) => line ? `> ${line}` : '>').join('\n')
      const updated: RelayContract = {
        ...target.contract,
        phase: 'plan',
        fixRound: 0,
        review: { verdict: 'PENDING', summary: '', evidence: '', counterexample: null },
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
        await ensureModelsLoaded(nextHarness)
        const availableModelIds = (modelsCache[nextHarness] ?? []).map((m) => m.id)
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
        updatedAt: new Date().toISOString()
      }

      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
      )

      if (!modelsCache[updated.implementer.harness]) {
        modelsCache[updated.implementer.harness] = await discoverModelsForHarness(
          updated.implementer.harness
        )
      }
      if (!modelsCache[updated.reviewer.harness]) {
        modelsCache[updated.reviewer.harness] = await discoverModelsForHarness(
          updated.reviewer.harness
        )
      }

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
    const savedPlanning = settings.sequentialPlanning ? await getStorageMap<string>(PLANNING_DEFAULTS_KEY) : null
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
      ...(savedPlanning ? { planning: parsePlanningConfig(savedPlanning) } : {})
    }
  }

  async function handleCreateContract(
    input?: RelayCreateContractInput
  ): Promise<RelayCommandResult> {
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
    startMessage = 'OpenRouter turn in progress.'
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

  orca.panels.handle('relay.runTests', async (input, { signal }) => handleRunTests(input, signal))
  orca.panels.handle('relay.runPlanning', async (input, { signal }) =>
    panelTurn(handleRunPlanning, input, signal, 'Planning in progress.'))
  orca.panels.handle('relay.approvePlan', async (input) => handleApprovePlan(input))
  orca.panels.handle('relay.runImplement', async (input, { signal }) =>
    panelTurn(handleRunImplement, input, signal)
  )
  orca.panels.handle('relay.runReview', async (input, { signal }) => panelTurn(handleRunReview, input, signal))
  orca.panels.handle('relay.captureVerdict', async (input) => handleCaptureVerdict(input))
  orca.panels.handle('relay.convertCounterexampleAndFix', async (input, { signal }) =>
    panelTurn(handleConvertCounterexampleAndFix, input, signal)
  )
  orca.panels.handle('relay.gateDecision', async (input) => handleGateDecision(input))
  orca.panels.handle('relay.updateContractConfig', async (input) =>
    handleUpdateContractConfig(input)
  )
  orca.panels.handle('relay.cancelAction', async () => {
    if (!activeActionAbort) {
      return { ok: false, message: 'No active command running.' }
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
    const res = await handleRunImplement(undefined, signal)
    return res.message
  })

  orca.commands.register('agentRelay.runReview', async (_args, { signal }) => {
    const res = await handleRunReview(undefined, signal)
    return res.message
  })

  orca.commands.register('agentRelay.fixCounterexample', async (_args, { signal }) => {
    const res = await handleConvertCounterexampleAndFix(undefined, signal)
    return res.message
  })

  orca.commands.register('agentRelay.accept', async () => {
    const res = await handleGateDecision({ decision: 'accept' })
    return res.message
  })

  // --- Register Events ---

  orca.events.on('workspace.changed', async () => {
    lastScopeDrift = []
    await publishState()
  })

  orca.events.on('agent.status.changed', async (payload) => {
    if (!activeSession?.terminalId || payload.terminalId !== activeSession.terminalId) return
    const sessionContract = activeSessionContract

    activeSession = {
      ...activeSession,
      ...(payload.terminalId ? { terminalId: payload.terminalId } : {}),
      ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      state: payload.state
    }
    if (activeSession.mode === 'interactive') {
      lastInteractiveSession = activeSession
    }
    if (activeSession.role === 'review' && payload.terminalId) {
      reviewerTerminals.add(payload.terminalId)
    }

    // In Interactive Review mode, attempt auto-capture once Reviewer finishes
    if (
      activeSession.role === 'review' &&
      activeSession.mode === 'interactive' &&
      payload.state === 'done' &&
      sessionContract &&
      activeSession.terminalId &&
      orca.host.has('terminal.read')
    ) {
      try {
        const readRes = await orca.host.call('terminal.read', {
          terminalId: activeSession.terminalId,
          maxLines: 500
        })
        const autoVerdict = parseReviewVerdictOutput(readRes.lines.join('\n'))
        if (autoVerdict) {
          await handleCaptureVerdict({ ...sessionContract, verdict: autoVerdict })
          return
        }
      } catch {
        // Ignore auto-capture failure; user can still click Capture Verdict
      }
    }

    // Auto-Review when an interactive Implement or Fix session finishes
    if (
      (activeSession.role === 'implement' || activeSession.role === 'fix') &&
      activeSession.mode === 'interactive' &&
      payload.state === 'done' &&
      sessionContract &&
      !busy
    ) {
      const terminalKey = activeSession.terminalId || `${activeSession.role}:${activeSession.startedAt}`
      if (!autoReviewedTerminals.has(terminalKey)) {
        try {
          const { contract } = await resolveTargetContract(sessionContract)
          if (contract.autoReview && (contract.phase === 'implement' || contract.phase === 'fix')) {
            autoReviewedTerminals.add(terminalKey)
            await handleRunReview(sessionContract)
            return
          }
        } catch {
          // A closed or switched workspace leaves the review available for a manual run.
        }
      }
    }

    await publishState()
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

    const extra = launchMeta.hookCommandFlags
      .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
      .join(' ')
    return next({
      ...event,
      command: `${event.command} ${extra}`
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

  // Initial status bar sync on worker startup
  await publishState()
}
