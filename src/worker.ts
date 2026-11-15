import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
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
  resolveExecutableOnPath,
  type HarnessInfo,
  type ModelOption,
  type RelayTurnRole
} from './harnesses'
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
  RelayUpdateContractConfigInput,
  TestRunResult
} from './protocol'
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
  isMutatingAgentToolCall,
  parseTestCommandSpec,
  reconcileModelAndEffort,
  sanitizeMultilineOutput,
  sanitizeUntrustedText,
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
      : null
  const outcome =
    launch?.outcome && typeof launch.outcome === 'object'
      ? (launch.outcome as Record<string, unknown>)
      : null
  if (typeof outcome?.handle === 'string') return outcome.handle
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

  const visit = (dir: string, depth: number) => {
    if (results.length >= 40 || depth > 2) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (results.length >= 40) return
      const full = path.join(dir, name)
      let st
      try {
        st = statSync(full)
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
      try {
        const raw = readFileSync(full, 'utf8')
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
  agent: string
  role: RelayTurnRole
  hookCommandFlags: string[]
  createdAt: number
}

interface DefaultPluginSettings {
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
      tooltip: 'Agent Relay: No .relay.md contract active in this workspace'
    }
  }

  if (activeSession && activeSession.state === 'working') {
    const label = activeSession.role === 'review' ? 'Reviewing' : activeSession.role === 'fix' ? 'Fixing' : 'Implementing'
    return {
      text: `Relay: ${label}...`,
      tone: 'accent',
      tooltip: `Agent Relay: ${contract.title} (${activeSession.harness} / ${activeSession.model || 'default'})`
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
    tooltip: `Agent Relay: ${contract.title} — ${mapped.label}`
  }
}

export default async function activate(orca: OrcaWorkerApi) {
  let cachedHarnesses: HarnessInfo[] = detectInstalledHarnesses()
  const modelsCache: Partial<Record<HarnessId, ModelOption[]>> = {}
  const refreshingModels = new Set<HarnessId>()
  let activeSession: ActiveSessionInfo | null = null
  let lastInteractiveSession: ActiveSessionInfo | null = null
  let pendingLaunch: PendingLaunchOverride | null = null
  const reviewerTerminals = new Set<string>()
  const autoReviewedTerminals = new Set<string>()
  let activeActionAbort: AbortController | null = null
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
      lastNotice = 'Canceled active Agent Relay operation.'
      const state = await publishState()
      return { ok: false, message: lastNotice, state }
    }
    lastError = err instanceof Error ? err.message : String(err)
    const state = await publishState()
    return { ok: false, message: lastError, state }
  }

  async function readSettings(): Promise<DefaultPluginSettings> {
    const raw = await orca.settings.get()
    return {
      implementerHarness: validateHarnessId(raw.defaultImplementerHarness, 'antigravity'),
      implementerModel: validateModelId(raw.defaultImplementerModel) || 'claude-sonnet-5-5-high',
      implementerEffort: validateEffortLevel(raw.defaultImplementerEffort, 'high'),
      reviewerHarness: validateHarnessId(raw.defaultReviewerHarness, 'antigravity'),
      reviewerModel: validateModelId(raw.defaultReviewerModel) || 'gemini-4-hydrogen-high',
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

  async function buildState(selectRelativePath?: string): Promise<RelayPluginState> {
    cachedHarnesses = detectInstalledHarnesses()
    const ws = await resolveFocusedWorkspace()
    const scanned = ws.workspacePath ? scanWorkspaceRelayFiles(ws.workspacePath) : []

    const activeByWs = await getStorageMap<string>(STORAGE_ACTIVE_CONTRACT_BY_WS)
    const testByWs = await getStorageMap<TestRunResult>(STORAGE_LAST_TEST_BY_WS)

    let activeRel: string | null = null
    if (selectRelativePath && scanned.some((c) => c.relativePath === selectRelativePath)) {
      activeRel = selectRelativePath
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
    const contracts: ContractFileSummary[] = scanned.map((item) => ({
      id: item.contract.id,
      title: item.contract.title,
      relativePath: item.relativePath,
      phase: item.contract.phase,
      fixRound: item.contract.fixRound,
      maxFixRounds: item.contract.maxFixRounds,
      updatedAt: item.contract.updatedAt
    }))

    // Ensure Antigravity + active harness models are loaded
    await ensureModelsLoaded('antigravity')
    if (activeEntry) {
      await ensureModelsLoaded(activeEntry.contract.implementer.harness)
      await ensureModelsLoaded(activeEntry.contract.reviewer.harness)
    }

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
      suggestedCommitMessage:
        activeEntry?.contract &&
        (activeEntry.contract.phase === 'accepted' || activeEntry.contract.review.verdict === 'PASS')
          ? buildSuggestedCommitMessage(activeEntry.contract)
          : null,
      busy,
      lastNotice,
      lastError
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
  }> {
    const ws = await resolveFocusedWorkspace()
    if (!ws.workspaceId || !ws.workspacePath) {
      throw new Error('No focused local workspace with a repository path.')
    }

    const scanned = scanWorkspaceRelayFiles(ws.workspacePath)
    const activeByWs = await getStorageMap<string>(STORAGE_ACTIVE_CONTRACT_BY_WS)

    let matchedRel: string | null = null
    let diskContract: RelayContract | null = null

    if (input?.relativePath) {
      const safeRel = validateRelativeWorkspacePath(input.relativePath)
      if (safeRel) {
        const hit = scanned.find((c) => c.relativePath === safeRel)
        if (hit) {
          matchedRel = hit.relativePath
          diskContract = hit.contract
        } else if (existsSync(path.join(ws.workspacePath, safeRel))) {
          matchedRel = safeRel
        }
      }
    }

    const requestedId = input?.relayId || input?.contract?.id
    if (!matchedRel && requestedId) {
      const byId = scanned.find((c) => c.contract.id === requestedId)
      if (byId) {
        matchedRel = byId.relativePath
        diskContract = byId.contract
      }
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

    if (matchedRel) {
      activeByWs[ws.workspaceId] = matchedRel
      await orca.storage.set(STORAGE_ACTIVE_CONTRACT_BY_WS, activeByWs as unknown as JsonValue)
    }

    return {
      workspaceId: ws.workspaceId,
      workspacePath: ws.workspacePath,
      relativePath: matchedRel,
      contract: effectiveContract
    }
  }

  function persistContractToDisk(
    workspacePath: string,
    relativePath: string | null,
    contract: RelayContract
  ): { writtenPath: string; markdown: string } {
    const markdown = serializeRelayMarkdown(contract)
    const targetRel =
      relativePath || `.orca/relay/${validateRelayId(contract.id)}.relay.md`
    const fullPath = path.join(workspacePath, targetRel)
    mkdirSync(path.dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, markdown, 'utf8')
    return { writtenPath: targetRel, markdown }
  }

  function writeTurnPromptFile(
    workspacePath: string,
    contractId: string,
    content: string
  ): string {
    const relayDir = path.join(workspacePath, '.orca', 'relay')
    mkdirSync(relayDir, { recursive: true })
    const gitignorePath = path.join(relayDir, '.gitignore')
    if (!existsSync(gitignorePath)) {
      writeFileSync(gitignorePath, '*\n', 'utf8')
    }
    const relPath = `.orca/relay/${validateRelayId(contractId)}.turn.md`
    writeFileSync(path.join(workspacePath, relPath), content, 'utf8')
    return relPath
  }

  function cleanupTurnPromptFile(workspacePath: string, contractId: string): void {
    const turnPath = path.join(workspacePath, '.orca', 'relay', `${validateRelayId(contractId)}.turn.md`)
    try {
      if (existsSync(turnPath)) {
        unlinkSync(turnPath)
      }
    } catch {
      // Ignore best-effort temp cleanup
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
    ':(exclude).orca/**'
  ] as const

  async function collectGitDiff(
    workspacePath: string,
    scopeEntries: readonly string[],
    signal?: AbortSignal
  ): Promise<{ diffText: string; scopeDriftFiles: string[] }> {
    const statusRes = await runCommandExecFile('git', ['status', '--short'], workspacePath, 8000, signal)
    const statRes = await runCommandExecFile('git', ['diff', '--stat', '--no-color'], workspacePath, 8000, signal)
    const unstagedRes = await runCommandExecFile(
      'git',
      ['diff', '--no-color', ...DIFF_EXCLUDE_PATHSPECS],
      workspacePath,
      10_000,
      signal
    )
    const stagedRes = await runCommandExecFile(
      'git',
      ['diff', '--cached', '--no-color', ...DIFF_EXCLUDE_PATHSPECS],
      workspacePath,
      10_000,
      signal
    )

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
    const relExec = validateRelativeWorkspacePath(parsed.spec.executable)
    let cmd = parsed.spec.executable
    let args = parsed.spec.args
    if (relExec && relExec.includes('/')) {
      const baseAbs = path.join(workspacePath, relExec)
      const candidates =
        process.platform === 'win32' ? [`${baseAbs}.bat`, `${baseAbs}.cmd`, `${baseAbs}.exe`, baseAbs] : [baseAbs]
      const matched = candidates.find((candidate) => existsSync(candidate))
      if (matched) {
        cmd = matched
      }
    } else {
      const resolved = resolveExecutableOnPath(parsed.spec.executable)
      if (resolved) {
        cmd = resolved.command
        args = [...resolved.prefixArgs, ...parsed.spec.args]
      }
    }

    const output = await runCommandExecFile(cmd, args, workspacePath, 120_000, signal)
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

    pendingLaunch = {
      workspaceId: options.workspaceId,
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
        title: `Agent Relay: Review ${options.verdict.verdict}`,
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

  async function handleRunImplement(
    input?: RelayContractActionInput,
    signal?: AbortSignal
  ): Promise<RelayCommandResult> {
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      const check = validateContractForImplement(target.contract)
      if (!check.ok) {
        lastError = check.errors.join(' ')
        const state = await publishState()
        return { ok: false, message: lastError, state }
      }

      const settings = await readSettings()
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
        const inv = buildHeadlessInvocation({
          harness: updated.implementer.harness,
          model: updated.implementer.model,
          effort: updated.implementer.effort,
          role: 'implement',
          turnFileRelPath,
          customCommandTemplate: settings.customCommandTemplate
        })
        if ('error' in inv) {
          throw new Error(inv.error)
        }
        activeSession = {
          role: 'implement',
          harness: updated.implementer.harness,
          model: updated.implementer.model,
          mode: 'headless',
          terminalId: null,
          sessionId: null,
          state: 'working',
          startedAt: Date.now()
        }
        await publishState(writtenPath)
        const out = await runCommandExecFile(
          inv.executable.command,
          inv.args,
          target.workspacePath,
          180_000,
          cancelable.signal
        )
        activeSession = {
          ...activeSession,
          state: out.exitCode === 0 ? 'done' : 'blocked'
        }
        if (out.exitCode !== 0) {
          throw new Error(
            sanitizeUntrustedText(out.stderr || out.stdout || 'Headless implement failed.', 300)
          )
        }
        lastNotice = `Headless Implement finished (${updated.implementer.model || updated.implementer.harness}). Ready for Review.`
      } else {
        const launch = await launchInteractiveTurn({
          workspaceId: target.workspaceId,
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
    signal?: AbortSignal
  ): Promise<RelayCommandResult> {
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      const settings = await readSettings()
      throwIfAborted(cancelable.signal)

      // 1. Gather real git diff (without noisy lockfiles) + run real tests first
      const { diffText: gitDiff, scopeDriftFiles } = await collectGitDiff(
        target.workspacePath,
        target.contract.scope,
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
      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        reviewingContract
      )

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
        const inv = buildHeadlessInvocation({
          harness: reviewingContract.reviewer.harness,
          model: reviewingContract.reviewer.model,
          effort: reviewingContract.reviewer.effort,
          role: 'review',
          turnFileRelPath,
          customCommandTemplate: settings.customCommandTemplate
        })
        if ('error' in inv) {
          throw new Error(inv.error)
        }
        activeSession = {
          role: 'review',
          harness: reviewingContract.reviewer.harness,
          model: reviewingContract.reviewer.model,
          mode: 'headless',
          terminalId: null,
          sessionId: null,
          state: 'working',
          startedAt: Date.now()
        }
        await publishState(writtenPath)

        const out = await runCommandExecFile(
          inv.executable.command,
          inv.args,
          target.workspacePath,
          180_000,
          cancelable.signal
        )
        const parsedVerdict = parseReviewVerdictOutput(out.stdout || out.stderr)
        activeSession = {
          ...activeSession,
          state: 'done'
        }
        if (!parsedVerdict) {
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
    signal?: AbortSignal
  ): Promise<RelayCommandResult> {
    busy = true
    lastError = null
    const cancelable = beginCancelableSignal(signal)
    try {
      const target = await resolveTargetContract(input)
      const updated = convertCounterexampleToEdgeCase(target.contract)
      const settings = await readSettings()

      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
      )
      const turnPrompt = buildTurnPromptFileContent({
        role: 'fix',
        contract: updated,
        contractRelativePath: writtenPath
      })
      const turnFileRelPath = writeTurnPromptFile(target.workspacePath, updated.id, turnPrompt)

      if (updated.implementMode === 'headless') {
        const inv = buildHeadlessInvocation({
          harness: updated.implementer.harness,
          model: updated.implementer.model,
          effort: updated.implementer.effort,
          role: 'fix',
          turnFileRelPath,
          customCommandTemplate: settings.customCommandTemplate
        })
        if ('error' in inv) throw new Error(inv.error)
        activeSession = {
          role: 'fix',
          harness: updated.implementer.harness,
          model: updated.implementer.model,
          mode: 'headless',
          terminalId: null,
          sessionId: null,
          state: 'working',
          startedAt: Date.now()
        }
        await publishState(writtenPath)
        const out = await runCommandExecFile(
          inv.executable.command,
          inv.args,
          target.workspacePath,
          180_000,
          cancelable.signal
        )
        activeSession = {
          ...activeSession,
          state: out.exitCode === 0 ? 'done' : 'blocked'
        }
        if (out.exitCode !== 0) {
          throw new Error(sanitizeUntrustedText(out.stderr || out.stdout || 'Fix run failed.', 260))
        }
        lastNotice = `Fix round ${updated.fixRound}/${updated.maxFixRounds} completed (headless). Re-run Review.`
      } else {
        const launch = await launchInteractiveTurn({
          workspaceId: target.workspaceId,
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

      orca.panels.post('relay.contractUpdated', {
        relayId: updated.id,
        relativePath: writtenPath,
        contract: updated,
        rawMarkdown: markdown
      } as unknown as JsonValue)
      const state = await publishState(writtenPath)
      return { ok: true, message: lastNotice, state, updatedMarkdown: markdown }
    } catch (err) {
      return handleActionError(err, cancelable.signal)
    } finally {
      cancelable.cleanup()
      busy = false
    }
  }

  async function handleGateDecision(input: RelayGateDecisionInput): Promise<RelayCommandResult> {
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
      const { writtenPath, markdown } = persistContractToDisk(
        target.workspacePath,
        target.relativePath,
        updated
      )
      lastScopeDrift = []
      if (input.decision === 'accept') {
        cleanupTurnPromptFile(target.workspacePath, updated.id)
      }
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
        implementMode:
          input.implementMode !== undefined
            ? validateExecutionMode(input.implementMode, next.implementMode)
            : next.implementMode,
        reviewMode:
          input.reviewMode !== undefined
            ? validateExecutionMode(input.reviewMode, next.reviewMode)
            : next.reviewMode,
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

  async function handleCreateContract(
    input?: RelayCreateContractInput
  ): Promise<RelayCommandResult> {
    lastError = null
    try {
      const ws = await resolveFocusedWorkspace()
      if (!ws.workspaceId || !ws.workspacePath) {
        throw new Error('Focus a local workspace before creating a Relay Contract.')
      }
      const settings = await readSettings()
      const title = sanitizeUntrustedText(input?.title || 'New Relay Task', 120) || 'New Relay Task'
      const slug = validateRelayId(input?.fileName || title, 'relay-task')
      const baseRel = slug.endsWith('.relay.md') ? slug : `${slug}.relay.md`
      const safeRel = validateRelativeWorkspacePath(baseRel) ?? 'task.relay.md'
      const fullPath = path.join(ws.workspacePath, safeRel)

      if (!existsSync(fullPath)) {
        const contract = createDefaultRelayContract({
          id: validateRelayId(slug),
          title,
          maxFixRounds: settings.maxFixRounds,
          implementMode: settings.implementMode,
          reviewMode: settings.reviewMode,
          autoReview: settings.autoReviewOnDone,
          testCommand: detectDefaultTestCommand(ws.workspacePath),
          implementer: {
            harness: settings.implementerHarness,
            model: settings.implementerModel,
            effort: settings.implementerEffort
          },
          reviewer: {
            harness: settings.reviewerHarness,
            model: settings.reviewerModel,
            effort: settings.reviewerEffort
          }
        })
        writeFileSync(fullPath, serializeRelayMarkdown(contract), 'utf8')
      }

      try {
        await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: safeRel })
      } catch {
        // Ignore in tests
      }

      lastNotice = `Opened ${safeRel}`
      const state = await publishState(safeRel)
      return { ok: true, message: lastNotice, state }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      const state = await publishState()
      return { ok: false, message: lastError, state }
    }
  }

  // --- Register Panel RPC handlers ---

  orca.panels.handle('relay.getState', async (input) => {
    return buildState(input?.selectRelativePath)
  })

  orca.panels.handle('relay.discoverModels', async (input: RelayDiscoverModelsInput, { signal }) => {
    const harness = validateHarnessId(input?.harness, 'antigravity')
    const models = await discoverModelsForHarness(harness, signal)
    modelsCache[harness] = models
    return { harness, models }
  })

  orca.panels.handle('relay.createContract', async (input) => handleCreateContract(input))

  orca.panels.handle('relay.openContract', async (input) => {
    const ws = await resolveFocusedWorkspace()
    const safeRel = validateRelativeWorkspacePath(input?.relativePath)
    if (!ws.workspaceId || !safeRel) {
      return { ok: false }
    }
    await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: safeRel })
    await publishState(safeRel)
    return { ok: true }
  })

  orca.panels.handle('relay.runTests', async (input, { signal }) => handleRunTests(input, signal))
  orca.panels.handle('relay.runImplement', async (input, { signal }) =>
    handleRunImplement(input, signal)
  )
  orca.panels.handle('relay.runReview', async (input, { signal }) => handleRunReview(input, signal))
  orca.panels.handle('relay.captureVerdict', async (input) => handleCaptureVerdict(input))
  orca.panels.handle('relay.convertCounterexampleAndFix', async (input, { signal }) =>
    handleConvertCounterexampleAndFix(input, signal)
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
    lastNotice = 'Canceled active Agent Relay operation.'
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
      ? `Agent Relay: ${state.activeContract.title} (${state.activeContract.phase})`
      : 'Agent Relay: No active contract'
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
    if (!activeSession) return
    const matchesTerminal =
      (activeSession.terminalId && payload.terminalId === activeSession.terminalId) ||
      (!activeSession.terminalId &&
        payload.workspaceId &&
        payload.state === 'working')

    if (!matchesTerminal) return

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
          await handleCaptureVerdict({ verdict: autoVerdict })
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
      !busy
    ) {
      const terminalKey = activeSession.terminalId || `${activeSession.role}:${activeSession.startedAt}`
      if (!autoReviewedTerminals.has(terminalKey)) {
        const currentState = await buildState()
        const active = currentState.activeContract
        if (active?.autoReview && (active.phase === 'implement' || active.phase === 'fix')) {
          autoReviewedTerminals.add(terminalKey)
          await handleRunReview({
            relayId: active.id,
            relativePath: currentState.activeRelativePath ?? undefined
          })
          return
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
      (event.workspaceId && event.workspaceId !== pendingLaunch.workspaceId)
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
      (activeSession?.role === 'review' &&
        activeSession.state === 'working' &&
        (!activeSession.terminalId || activeSession.terminalId === event.terminalId))

    if (isTrackedReviewer && isMutatingAgentToolCall(event.tool, event.input)) {
      return {
        deny: `Agent Relay Read-Only Reviewer session blocked mutating tool "${event.tool}". Return a JSON counterexample instead of editing files.`
      }
    }
    return next(event)
  })

  // Initial status bar sync on worker startup
  await publishState()
}
