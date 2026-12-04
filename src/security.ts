// Security boundary helpers for Agent Relay:
// - Strict allowlist validation for harnesses, models, effort levels, execution modes, and relay IDs
// - Safe workspace-relative path resolution (prevents path traversal and .git writes)
// - Safe test-command parsing (zero shell interpolation)
// - ANSI/OSC terminal escape stripping and secret redaction

export type HarnessId =
  | 'antigravity'
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'cursor'
  | 'opencode'
  | 'openrouter'
  | 'custom'

export type EffortLevel = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type ExecutionMode = 'interactive' | 'headless'
export type MaxFixRounds = 0 | 1 | 2

export const CREDENTIAL_PATH_NAMES = [
  '.env', '.envrc', '.npmrc', '.git-credentials', '.netrc', '_netrc', '.pypirc',
  '.aws', '.docker', '.gnupg', '.kube', '.ssh'
] as const

export function isCredentialPathEntry(entry: string): boolean {
  const name = entry.toLowerCase()
  return name.startsWith('.env.') || CREDENTIAL_PATH_NAMES.some((privateName) => privateName === name)
}

export function supportsReadOnlyReview(harness: HarnessId): boolean {
  return harness === 'antigravity' || harness === 'claude' || harness === 'codex' ||
    harness === 'gemini' || harness === 'openrouter'
}

const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bntn_[A-Za-z0-9]{12,}\b/g,
  /\bsecret_[A-Za-z0-9]{16,}\b/g,
  /\blin_api_[A-Za-z0-9]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bATATT3x[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi
]

const ALLOWED_HARNESSES = new Set<HarnessId>([
  'antigravity',
  'claude',
  'codex',
  'gemini',
  'cursor',
  'opencode',
  'openrouter',
  'custom'
])

const ALLOWED_EFFORTS = new Set<EffortLevel>([
  'default',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
])

const OPENROUTER_MODEL_REGEX = /^(?:~?[a-z0-9][a-z0-9._-]*|@preset)\/[a-z0-9][a-z0-9._:/+@-]*$/i
const SAFE_MODEL_REGEX = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/
const SAFE_RELAY_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/
const SHELL_META_REGEX = /[;&|`$<>\\!\r\n\0]/
const TEMPLATE_SHELL_META_REGEX = /[;&|`$<>!\r\n\0]/
const SAFE_TOKEN_REGEX = /^[A-Za-z0-9._:/@=-]+$/

const ALLOWED_TEST_BINARIES = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'npx',
  'node',
  'vitest',
  'jest',
  'pytest',
  'python',
  'python3',
  'uv',
  'poetry',
  'pipenv',
  'tox',
  'php',
  'phpunit',
  'pest',
  'composer',
  'vendor/bin/phpunit',
  './vendor/bin/phpunit',
  'vendor/bin/pest',
  './vendor/bin/pest',
  'phpstan',
  'cargo',
  'go',
  'dotnet',
  'bundle',
  'rspec',
  'rake',
  'mvn',
  'gradle',
  './gradlew',
  'orca',
  'make',
  'ctest'
])

/**
 * Redacts common API token and credential patterns from text before storing or prompting.
 */
export function redactSecrets(input: string): string {
  let result = input
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '[REDACTED_SECRET]')
  }
  return result
}

/**
 * Strips ANSI/OSC terminal escape sequences, control bytes, and known secret patterns.
 */
export function sanitizeUntrustedText(input: string, maxLength = 8000): string {
  if (!input) return ''
  const stripped = input.replace(ANSI_ESCAPE_REGEX, '').replace(CONTROL_CHARS_REGEX, '')
  const redacted = redactSecrets(stripped)
  return redacted.trim().slice(0, maxLength)
}

/**
 * Sanitizes text intended to remain multi-line (diffs, test logs, markdown bodies) while removing
 * terminal escape sequences, null/control bytes, and embedded secrets.
 */
export function sanitizeMultilineOutput(input: string, maxLength = 24_000): string {
  if (!input) return ''
  const normalized = input.replace(/\r\n/g, '\n')
  const stripped = normalized.replace(ANSI_ESCAPE_REGEX, '').replace(CONTROL_CHARS_REGEX, '')
  const redacted = redactSecrets(stripped)
  if (redacted.length <= maxLength) return redacted
  return `${redacted.slice(0, maxLength)}\n... [truncated]`
}

/**
 * Validates a harness identifier against the supported allowlist.
 */
export function validateHarnessId(raw: unknown, fallback: HarnessId = 'antigravity'): HarnessId {
  const candidate = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (ALLOWED_HARNESSES.has(candidate as HarnessId)) {
    return candidate as HarnessId
  }
  return fallback
}

/**
 * Validates a model ID string (returns empty string when unset or invalid).
 */
export function validateModelId(raw: unknown, harness?: HarnessId): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (harness === 'openrouter') {
    // OpenRouter accepts author/model, ~author/alias, :variants and @preset/name.
    return trimmed.length <= 256 && OPENROUTER_MODEL_REGEX.test(trimmed) ? trimmed : ''
  }
  if (!trimmed || !SAFE_MODEL_REGEX.test(trimmed)) {
    return ''
  }
  return trimmed
}

/**
 * Validates a reasoning effort level.
 */
export function validateEffortLevel(raw: unknown, fallback: EffortLevel = 'high'): EffortLevel {
  const candidate = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (ALLOWED_EFFORTS.has(candidate as EffortLevel)) {
    return candidate as EffortLevel
  }
  return fallback
}

const MODEL_EFFORT_SUFFIX_REGEX = /-(low|medium|high|xhigh|max)$/i

/**
 * Extracts the encoded effort suffix from Antigravity model IDs such as `gemini-3.8-flash-low`.
 */
export function extractModelEffortSuffix(model: string): EffortLevel | null {
  const match = model.trim().match(MODEL_EFFORT_SUFFIX_REGEX)
  if (!match || !match[1]) return null
  return match[1].toLowerCase() as EffortLevel
}

/**
 * Keeps Antigravity model slugs (`*-low`/`*-medium`/`*-high`/`*-xhigh`) and `effort` consistent
 * so CLI invocations never pass conflicting `--model` and `--effort` flags.
 */
export function reconcileModelAndEffort(options: {
  harness: HarnessId
  currentModel: string
  currentEffort: EffortLevel
  nextModel?: string
  nextEffort?: EffortLevel
  availableModelIds?: readonly string[]
}): { model: string; effort: EffortLevel } {
  const modelProvided = options.nextModel !== undefined
  const effortProvided = options.nextEffort !== undefined
  let model = modelProvided ? validateModelId(options.nextModel, options.harness) : options.currentModel
  let effort = effortProvided
    ? validateEffortLevel(options.nextEffort, options.currentEffort)
    : options.currentEffort

  if (options.harness !== 'antigravity') {
    return { model, effort }
  }

  if (modelProvided && model) {
    const suffix = extractModelEffortSuffix(model)
    if (suffix) {
      effort = suffix
    }
    return { model, effort }
  }

  if (effortProvided && model && effort !== 'default') {
    const currentSuffix = extractModelEffortSuffix(model)
    if (currentSuffix && currentSuffix !== effort) {
      const candidate = model.replace(MODEL_EFFORT_SUFFIX_REGEX, `-${effort}`)
      if (options.availableModelIds?.includes(candidate)) {
        model = candidate
      } else {
        // Keep effort aligned with the fixed-suffix model if no matching variant exists
        effort = currentSuffix
      }
    }
  }

  return { model, effort }
}

/**
 * Validates an execution mode (`interactive` or `headless`).
 */
export function validateExecutionMode(raw: unknown, fallback: ExecutionMode = 'interactive', harness?: HarnessId): ExecutionMode {
  if (harness === 'openrouter') return 'headless'
  const candidate = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (candidate === 'interactive' || candidate === 'headless') {
    return candidate
  }
  return fallback
}

/**
 * Validates max remediation fix rounds (`0`, `1`, or `2`).
 */
export function validateMaxFixRounds(raw: unknown, fallback: MaxFixRounds = 1): MaxFixRounds {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
  if (num === 0 || num === 1 || num === 2) {
    return num
  }
  return fallback
}

/**
 * Normalizes and validates a relay contract ID into a safe lowercase kebab-case slug.
 */
export function validateRelayId(raw: unknown, fallback = 'relay-contract'): string {
  const candidate =
    typeof raw === 'string'
      ? raw
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 64)
      : ''
  if (candidate && SAFE_RELAY_ID_REGEX.test(candidate)) {
    return candidate
  }
  return fallback
}

/**
 * Validates a workspace-relative file path (rejects absolute paths, drive letters, `..`, and `.git`).
 */
export function validateRelativeWorkspacePath(rawPath: string | undefined): string | null {
  if (!rawPath) return null
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
  if (
    !normalized ||
    normalized.length > 180 ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001F\u007F]/.test(normalized)
  ) {
    return null
  }
  const segments = normalized.split('/').filter(Boolean)
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === '.' || seg === '..') ||
    segments[0]?.toLowerCase() === '.git'
  ) {
    return null
  }
  return segments.join('/')
}

export interface ParsedTestCommand {
  executable: string
  args: string[]
  display: string
}

/**
 * Parses a verification test command into an allowlisted executable + argument list without shell
 * interpolation. Rejects chaining operators, redirections, subshells, and unknown binaries.
 */
/**
 * Splits a command string into argv tokens preserving single- and double-quoted segments
 * (for example paths with spaces on Windows).
 */
export function tokenizeCommandLine(
  rawCommand: string
): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const trimmed = rawCommand.trim()
  if (!trimmed) {
    return { ok: false, error: 'Command is empty.' }
  }
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote) {
    return { ok: false, error: 'Unterminated quote in command.' }
  }
  if (current) {
    tokens.push(current)
  }
  if (tokens.length === 0) {
    return { ok: false, error: 'Command is empty.' }
  }
  return { ok: true, tokens }
}

/**
 * Checks whether a CLI template contains dangerous shell control characters (`;`, `&`, `|`,
 * redirections, command substitution, control breaks), while permitting Windows backslashes.
 */
export function hasUnsafeTemplateShellMeta(rawTemplate: string): boolean {
  return TEMPLATE_SHELL_META_REGEX.test(rawTemplate)
}

export function parseTestCommandSpec(raw: string | undefined): {
  ok: true
  spec: ParsedTestCommand
} | {
  ok: false
  error: string
} {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) {
    return { ok: false, error: 'Verification test command is empty.' }
  }
  if (trimmed.length > 200 || SHELL_META_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: 'Test command contains disallowed shell characters or exceeds 200 chars.'
    }
  }

  const parsedTokens = tokenizeCommandLine(trimmed)
  if (!parsedTokens.ok) {
    return {
      ok: false,
      error: parsedTokens.error.replace('command', 'verification test command')
    }
  }
  const { tokens } = parsedTokens

  const executable = tokens[0]!.toLowerCase()
  if (!ALLOWED_TEST_BINARIES.has(executable)) {
    return {
      ok: false,
      error: `Unsupported test runner "${tokens[0]}". Allowed: ${Array.from(ALLOWED_TEST_BINARIES).join(', ')}.`
    }
  }
  const args = tokens.slice(1)
  for (const arg of args) {
    if (!arg || !SAFE_TOKEN_REGEX.test(arg)) {
      return {
        ok: false,
        error: `Unsafe token "${arg}" in verification test command.`
      }
    }
  }

  return {
    ok: true,
    spec: {
      executable,
      args,
      display: [executable, ...args].join(' ')
    }
  }
}

/**
 * Checks whether a tool name + input represents a write/edit/mutating operation that must be
 * blocked when an active Reviewer session triggers `agent.tool.before`.
 */
export function isMutatingAgentToolCall(toolName: string, input: unknown): boolean {
  const normalizedTool = toolName.trim().toLowerCase()
  const writeTools = new Set([
    'write',
    'write_file',
    'write_to_file',
    'edit',
    'edit_file',
    'multiedit',
    'multi_edit',
    'replace_file_content',
    'multi_replace_file_content',
    'notebookedit',
    'notebook_edit',
    'create_file',
    'delete_file',
    'remove_file',
    'apply_patch',
    'patch'
  ])
  if (writeTools.has(normalizedTool)) {
    return true
  }

  if (
    normalizedTool === 'bash' ||
    normalizedTool === 'shell' ||
    normalizedTool === 'run_command' ||
    normalizedTool === 'terminal' ||
    normalizedTool === 'exec'
  ) {
    const cmdText = extractCommandTextFromToolInput(input)
    if (!cmdText) return true
    // Allow strictly read-only inspections (including benign pipes like `git diff | head`),
    // while blocking output redirections, command substitution, POSIX/Windows file mutations,
    // package installations, git state writes, and inline eval flags (`node -e`, `python -c`).
    const mutatingPattern = new RegExp(
      [
        '>',
        '`',
        '\\$\\(',
        '\\|\\s*(?:tee|sh|bash|zsh|dash|ksh|fish|cmd|powershell|pwsh|python\\d*|py|node|perl|ruby|php|xargs)\\b',
        '\\b(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|truncate|dd|sed\\s+-i|perl\\s+-i|tee)\\b',
        '\\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Rename-Item|Move-Item|Copy-Item|Clear-Content|Clear-Item|Set-Item|Set-ItemProperty|del|erase|rd|ren|rename|move|copy|xcopy|robocopy)\\b',
        '\\bgit\\s+(?:add|commit|push|pull|fetch|reset|checkout|switch|restore|rebase|merge|cherry-pick|apply|am|clean|rm|mv|tag|branch\\s+-[dDmM]|stash\\s+(?:push|save|pop|apply|drop|clear))\\b',
        '\\b(?:npm|pnpm|yarn|bun|pip\\d*|uv|composer|cargo)\\s+(?:install|i|add|remove|uninstall|update|upgrade|init|publish)\\b',
        '\\b(?:npx|pnpx|bunx)\\b',
        '\\b(?:node|deno|bun)\\s+(?:-e|--eval|-p|--print)\\b',
        '\\b(?:python\\d*|py)\\s+-c\\b',
        '\\bphp\\s+-r\\b',
        '\\b(?:perl|ruby)\\s+-e\\b',
        '\\b(?:powershell|pwsh)\\s+(?:-c|-command|-encodedcommand|-enc)\\b',
        '\\bcurl\\b[^\\n]*\\s(?:-o|-O|--output|--remote-name)\\b',
        '\\bwget\\b[^\\n]*\\s(?:-O|--output-document)\\b'
      ].join('|'),
      'i'
    )
    if (mutatingPattern.test(cmdText)) {
      return true
    }
    return false
  }

  return false
}

function extractCommandTextFromToolInput(input: unknown): string {
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return ''
  const record = input as Record<string, unknown>
  for (const key of ['command', 'CommandLine', 'cmd', 'script', 'text']) {
    const val = record[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return ''
}
