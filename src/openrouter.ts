import { createHash } from 'node:crypto'
import type { ModelOption } from './harnesses'
import { workspaceFile } from './workspace-files'
import { isCredentialPathEntry, redactSecrets, sanitizeUntrustedText, validateModelId, validateRelativeWorkspacePath } from './security'

export interface OpenRouterUsage {
  monthly: number | null
  total: number | null
  monthlyLimit: number | null
}

export interface OpenRouterTurnUsage {
  responses: number
  promptTokens: number | null
  completionTokens: number | null
  cost: number | null
}

type Message = { role: 'system' | 'user' | 'assistant'; content: string }

function reportedAmount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

async function request(key: string, endpoint: 'key' | 'models/user' | 'chat/completions', body?: object, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const timeout = AbortSignal.timeout(endpoint === 'chat/completions' ? 100_000 : 10_000)
  let response: Response
  try {
    response = await fetch('https://openrouter.ai/api/v1/' + endpoint, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
  } catch {
    signal?.throwIfAborted()
    throw new Error(timeout.aborted ? 'OpenRouter timed out.' : 'Could not reach OpenRouter.')
  }
  if (!response.ok) {
    const hint = response.status === 401 ? ' Check the saved API key.'
      : response.status === 402 ? ' Check the key’s credit limit and balance.'
      : response.status === 404 ? ' Check the selected model ID and provider availability.'
      : ''
    throw new Error(`OpenRouter request failed (HTTP ${response.status}).${hint}`)
  }
  try {
    return await response.json()
  } catch {
    throw new Error('OpenRouter returned an unreadable response.')
  }
}

export async function getOpenRouterUsage(key: string, signal?: AbortSignal): Promise<OpenRouterUsage> {
  const data = (await request(key, 'key', undefined, signal))?.data
  const total = reportedAmount(data?.usage)
  const monthly = reportedAmount(data?.usage_monthly)
  if (total === null && monthly === null) throw new Error('OpenRouter did not report spending for this key.')
  return { total, monthly, monthlyLimit: data.limit_reset === 'monthly' ? reportedAmount(data.limit) : null }
}

export async function getOpenRouterModels(key: string, signal?: AbortSignal): Promise<ModelOption[]> {
  const data = (await request(key, 'models/user', undefined, signal))?.data
  if (!Array.isArray(data)) throw new Error('OpenRouter returned an unreadable model catalog.')
  const models: ModelOption[] = []
  for (const item of data) {
    const id = validateModelId(item?.id, 'openrouter')
    if (id) models.push({ id, label: typeof item.name === 'string' ? sanitizeUntrustedText(item.name, 100) || id : id })
  }
  return models.sort((a, b) => a.id.localeCompare(b.id))
}

const editInstructions = [
  'Implement the relay turn in the workspace. Respond with one JSON object per message.',
  'Ask for context with {"list":["src"],"read":[{"path":"src/example.ts","startLine":1,"endLine":120}]}. Paths are workspace-relative. The root listing is provided.',
  'Line ranges are inclusive, 1-based and limited to 200 lines. A string in "read" reads a whole file.',
  'Search named files for literal case-sensitive text with {"search":{"text":"symbolName","paths":["src/example.ts"]}}. Search reports locations, then use "read" for the relevant lines.',
  'When ready, return {"edits":[{"path":"src/example.ts","before":"unique existing text","after":"replacement text"}]}.',
  'Read an existing file before editing it. Use before:null to create a new file. Edits to a file apply in order.',
  'If Dorca rejects an action, use its feedback to correct the next JSON object.',
  'Include relevant tests. To report that the task cannot be completed, return {"error":"reason"}.'
].join('\n')

const maxContextChars = 1_000_000
const maxTurnRounds = 16
const maxCorrections = 2
const maxReadLines = 200
const maxSearchFiles = 12
const maxSearchMatches = 20
const maxSearchFileChars = 250_000
const privateEntry = /^(?:\.git|\.orca|\.codex|\.claude|node_modules)$/i

function allowedSourcePath(value: unknown, contractPath: string): string | null {
  const rel = typeof value === 'string' ? validateRelativeWorkspacePath(value) : null
  if (!rel || rel.toLowerCase() === contractPath.toLowerCase() || rel.toLowerCase().endsWith('.relay.md')) return null
  // Windows short names can alias protected directories such as .git.
  if (process.platform === 'win32' && /~[0-9]+(?:\.|\/|$)/i.test(rel)) return null
  return rel.split('/').some(part => privateEntry.test(part) || isCredentialPathEntry(part)) ? null : rel
}

function sourcePath(value: unknown, contractPath: string): string {
  const rel = allowedSourcePath(value, contractPath)
  if (!rel) throw new Error('OpenRouter requested an unavailable workspace path.')
  return rel
}

// Only validation failures raised before writes may be retried in the same turn.
class OpenRouterActionError extends Error {}

type Edit = { path?: unknown; before?: unknown; after?: unknown }

function applyEdits(
  workspacePath: string,
  contractPath: string,
  originalDigests: Map<string, string>,
  edits: Edit[],
  signal: AbortSignal
): string {
  // Validate every edit before touching disk. Retain exact source text, including CRLF.
  const changes = new Map<string, string>()
  for (const edit of edits) {
    signal.throwIfAborted()
    const rel = sourcePath(edit?.path, contractPath)
    if (typeof edit?.after !== 'string') throw new OpenRouterActionError('Replacement text must be a string.')
    let current = changes.get(rel)
    const digest = originalDigests.get(rel)
    if (current === undefined && digest !== undefined) {
      const source = readSource(workspacePath, rel)
      if (source === null || sourceDigest(source) !== digest) {
        throw new Error('Workspace file changed during the OpenRouter turn: ' + rel)
      }
      current = source
    }
    if (edit.before === null && current === undefined) {
      changes.set(rel, edit.after)
      continue
    }
    if (current === undefined || typeof edit.before !== 'string' || (!edit.before && current !== '')) {
      throw new OpenRouterActionError('Read the file before replacing existing text: ' + rel)
    }
    const eol = current.includes('\r\n') ? '\r\n' : '\n'
    const before = edit.before.replace(/\r?\n/g, eol)
    const start = current.indexOf(before)
    if (start === -1 || start !== current.lastIndexOf(before)) {
      throw new OpenRouterActionError('Edit did not match unique text in ' + rel + '. Read the current lines and use more unchanged surrounding text.')
    }
    changes.set(rel, current.slice(0, start) + edit.after.replace(/\r?\n/g, eol) + current.slice(start + before.length))
  }
  signal.throwIfAborted()
  const written: string[] = []
  for (const [rel, content] of changes) {
    try {
      const digest = originalDigests.get(rel)
      if (digest === undefined) {
        workspaceFile(workspacePath, rel, 'createExclusive', content)
      } else {
        workspaceFile(workspacePath, rel, 'writeChecked', content, digest)
      }
    } catch {
      throw new Error(`Could not save ${rel}. Files already saved this turn: ${written.join(', ') || 'none'}.`)
    }
    written.push(rel)
  }
  if (!written.length) return 'No files changed.'
  return `Updated ${written.length} ${written.length === 1 ? 'file' : 'files'}.`
}

function parseAction(answer: string): Record<string, unknown> {
  let action: unknown
  try {
    action = JSON.parse(answer.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ''))
  } catch {
    throw new OpenRouterActionError('OpenRouter returned invalid edit JSON. Return a single JSON object.')
  }
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new OpenRouterActionError('Return a single JSON object.')
  }
  return action as Record<string, unknown>
}

function readSpec(value: unknown, contractPath: string): { path: string; startLine?: number; endLine?: number } {
  if (!value || typeof value !== 'object') return { path: sourcePath(value, contractPath) }
  const { path, startLine, endLine } = value as Record<string, unknown>
  if (typeof startLine !== 'number' || typeof endLine !== 'number' || !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine || endLine - startLine >= maxReadLines) {
    throw new OpenRouterActionError('Use inclusive 1-based startLine and endLine for a range of at most 200 lines.')
  }
  return { path: sourcePath(path, contractPath), startLine, endLine }
}

function searchSource(
  value: unknown, workspacePath: string, contractPath: string, signal: AbortSignal
) {
  const { text, paths } = (value ?? {}) as Record<string, unknown>
  if (typeof text !== 'string' || !text.trim() || text.length > 160 || /[\r\n\0]/.test(text) ||
      !Array.isArray(paths) || !paths.length || paths.length > maxSearchFiles) {
    throw new OpenRouterActionError('Search requires literal, single-line text and up to 12 named files.')
  }
  const files = new Set(paths.map(path => sourcePath(path, contractPath)))
  const matches: { path: string; line: number; text: string }[] = []
  const skipped: string[] = []
  for (const path of files) {
    signal.throwIfAborted()
    const content = readSource(workspacePath, path)
    const displayPath = redactSecrets(path)
    if (content === null || content.length > maxSearchFileChars) {
      skipped.push(displayPath)
      continue
    }
    const lines = redactedSource(content).split(/\r?\n/)
    for (let index = 0; index < lines.length; index++) {
      const sourceLine = lines[index]!
      const offset = sourceLine.indexOf(text)
      if (offset === -1) continue
      if (matches.length === maxSearchMatches) return { matches, skipped, truncated: true }
      const start = Math.max(0, offset - 100)
      matches.push({ path: displayPath, line: index + 1, text: sourceLine.slice(start, start + 300) })
    }
  }
  return { matches, skipped, truncated: false }
}

function readSource(workspacePath: string, path: string): string | null {
  let content: string
  try {
    content = workspaceFile(workspacePath, path, 'read')
  } catch {
    return null
  }
  return content.includes('\u0000') || content.includes('\uFFFD') ? null : content
}

function sourceDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function redactedSource(text: string): string {
  // Mask cross-line Bearer values without shifting the source's line numbers.
  return redactSecrets(text.replace(/(\bBearer[^\S\n]*\n\s*)[A-Za-z0-9._~+/=-]{20,}\b/gi, '$1[REDACTED_SECRET]'))
}

export async function runOpenRouterTurn(options: {
  key: string
  model: string
  review: boolean
  prompt: string
  workspacePath: string
  contractPath: string
  signal: AbortSignal
  onUsage?: (usage: OpenRouterTurnUsage) => void
}): Promise<string> {
  const { key, model, prompt, workspacePath, contractPath, signal } = options
  const messages: Message[] = []
  const usage: OpenRouterTurnUsage = { responses: 0, promptTokens: null, completionTokens: null, cost: null }
  if (!key || !validateModelId(model, 'openrouter')) throw new Error('Save an OpenRouter key and choose a model ID first.')

  function addAmount(sum: number | null, value: unknown): number | null {
    const amount = reportedAmount(value)
    if (!usage.responses) return amount
    return sum !== null && amount !== null ? reportedAmount(sum + amount) : null
  }

  async function complete(): Promise<string> {
    const reply = await request(key, 'chat/completions', { model, messages, usage: { include: true } }, signal)
    usage.promptTokens = addAmount(usage.promptTokens, reply?.usage?.prompt_tokens)
    usage.completionTokens = addAmount(usage.completionTokens, reply?.usage?.completion_tokens)
    usage.cost = addAmount(usage.cost, reply?.usage?.cost)
    usage.responses++
    signal.throwIfAborted()
    const choice = reply?.choices?.[0]
    if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string' || !choice.message.content.trim()) {
      throw new Error('OpenRouter did not return a complete text response. Check the model and its output limit.')
    }
    return choice.message.content
  }

  if (options.review) {
    messages.push({ role: 'user', content: redactSecrets(prompt) })
    try {
      return await complete()
    } finally {
      if (usage.responses) options.onUsage?.(usage)
    }
  }

  function list(dir: string) {
    const names: string[] = JSON.parse(workspaceFile(workspacePath, dir, 'list'))
    return names.filter(name => allowedSourcePath(dir === '.' ? name : dir + '/' + name, contractPath))
      .slice(0, 1000).map(redactSecrets)
  }

  const originalDigests = new Map<string, string>()
  let contextSize = 0
  function contextFor(action: Record<string, unknown>): string {
    const dirs = action.list ?? []
    const files = action.read ?? []
    if (!Array.isArray(dirs) || !Array.isArray(files) || dirs.length + files.length > 32 ||
        (dirs.length + files.length === 0 && action.search === undefined)) {
      throw new OpenRouterActionError('Request up to 32 files or directories, a search, or a final edit batch.')
    }

    const context: string[] = []
    let size = contextSize + 2
    const readDigests = new Map<string, string>()
    function append(value: object) {
      const entry = JSON.stringify(value)
      size += entry.length + 1
      if (size > maxContextChars) {
        throw new OpenRouterActionError('The requested source exceeds the turn context limit. Request fewer files or narrower line ranges.')
      }
      context.push(entry)
    }
    for (const dir of dirs) {
      signal.throwIfAborted()
      const rel = dir === '.' ? '.' : sourcePath(dir, contractPath)
      let entries: string[] | string
      try {
        entries = list(rel)
      } catch {
        entries = 'Directory unavailable.'
      }
      append({ path: redactSecrets(rel), content: entries })
    }
    for (const entry of files) {
      signal.throwIfAborted()
      const { path: rel, startLine, endLine } = readSpec(entry, contractPath)
      const displayPath = redactSecrets(rel)
      const content = readSource(workspacePath, rel)
      if (content === null) {
        append({ path: displayPath, content: 'UTF-8 source file unavailable.' })
        continue
      }
      const digest = sourceDigest(content)
      const previous = readDigests.get(rel) ?? originalDigests.get(rel)
      if (previous !== undefined && previous !== digest) {
        throw new Error('Workspace file changed during the OpenRouter turn: ' + rel)
      }
      const safe = redactedSource(content)
      if (startLine === undefined) {
        append({ path: displayPath, content: safe })
      } else {
        const lines = safe.split(/\r?\n/)
        append({
          path: displayPath, startLine, totalLines: lines.length,
          content: lines.slice(startLine - 1, endLine).join('\n')
        })
        if (startLine > lines.length) continue
      }
      readDigests.set(rel, digest)
    }
    if (action.search !== undefined) append({ search: searchSource(action.search, workspacePath, contractPath, signal) })
    for (const [rel, digest] of readDigests) originalDigests.set(rel, digest)
    return '[' + context.join(',') + ']'
  }

  try {
    signal.throwIfAborted()
    messages.push({ role: 'system', content: editInstructions }, {
      role: 'user', content: redactSecrets(prompt) + '\nWorkspace root: ' + JSON.stringify(list('.'))
    })
    let corrections = 0
    for (let round = 0; round < maxTurnRounds; round++) {
      const answer = await complete()
      let reply: string
      try {
        const action = parseAction(answer)
        if (typeof action.error === 'string') {
          throw new Error('OpenRouter could not complete the turn: ' + sanitizeUntrustedText(action.error, 200))
        }
        if (Array.isArray(action.edits)) {
          if (action.edits.length > 64) throw new OpenRouterActionError('Return at most 64 edits in a single batch.')
          return applyEdits(workspacePath, contractPath, originalDigests, action.edits, signal)
        }
        reply = contextFor(action)
      } catch (error) {
        if (!(error instanceof OpenRouterActionError) || corrections === maxCorrections || round === maxTurnRounds - 1) throw error
        corrections++
        reply = 'Action rejected before any write. ' + sanitizeUntrustedText(error.message, 400)
      }
      contextSize += reply.length
      messages.push({ role: 'assistant', content: redactSecrets(answer).slice(0, 8_000) }, { role: 'user', content: reply })
    }
    throw new Error('OpenRouter reached the context request limit before returning edits.')
  } finally {
    if (usage.responses) options.onUsage?.(usage)
  }
}
