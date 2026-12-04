import { createHash } from 'node:crypto'
import type { ModelOption } from './harnesses'
import { workspaceFile } from './workspace-files'
import { isCredentialPathEntry, redactSecrets, sanitizeUntrustedText, validateModelId, validateRelativeWorkspacePath } from './security'

export interface OpenRouterUsage {
  monthly: number | null
  total: number | null
  monthlyLimit: number | null
}

type Message = { role: 'system' | 'user' | 'assistant'; content: string }

async function request(key: string, endpoint: 'key' | 'models/user' | 'chat/completions', body?: object, signal?: AbortSignal) {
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
  const amount = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
  const total = amount(data?.usage)
  const monthly = amount(data?.usage_monthly)
  if (total === null && monthly === null) throw new Error('OpenRouter did not report spending for this key.')
  return { total, monthly, monthlyLimit: data.limit_reset === 'monthly' ? amount(data.limit) : null }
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
  'Ask for context with {"list":["src"],"read":["src/example.ts"]}. Paths are workspace-relative. The root listing is provided.',
  'When ready, return {"edits":[{"path":"src/example.ts","before":"unique existing text","after":"replacement text"}]}.',
  'Read an existing file before editing it. Use before:null to create a new file. Edits to a file apply in order.',
  'Include relevant tests. To report that the task cannot be completed, return {"error":"reason"}.'
].join('\n')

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

type Edit = { path?: unknown; before?: unknown; after?: unknown }

function applyEdits(
  workspacePath: string,
  contractPath: string,
  originals: Map<string, string>,
  edits: Edit[],
  signal: AbortSignal
): string {
  // Validate every edit before touching disk. Retain exact source text, including CRLF.
  const changes = new Map<string, string>()
  for (const edit of edits) {
    const rel = sourcePath(edit?.path, contractPath)
    if (typeof edit?.after !== 'string') throw new Error('Invalid OpenRouter replacement text.')
    const current = changes.get(rel) ?? originals.get(rel)
    if (edit.before === null && current === undefined) {
      changes.set(rel, edit.after)
      continue
    }
    if (current === undefined || typeof edit.before !== 'string' || (!edit.before && current !== '')) {
      throw new Error('OpenRouter must read a file before replacing existing text: ' + rel)
    }
    const eol = current.includes('\r\n') ? '\r\n' : '\n'
    const before = edit.before.replace(/\r?\n/g, eol)
    const start = current.indexOf(before)
    if (start === -1 || start !== current.lastIndexOf(before)) {
      throw new Error('OpenRouter edit did not match unique text in ' + rel)
    }
    changes.set(rel, current.slice(0, start) + edit.after.replace(/\r?\n/g, eol) + current.slice(start + before.length))
  }
  for (const rel of changes.keys()) {
    if (originals.has(rel) && workspaceFile(workspacePath, rel, 'read') !== originals.get(rel)) {
      throw new Error('Workspace file changed during the OpenRouter turn: ' + rel)
    }
  }
  signal.throwIfAborted()
  const written: string[] = []
  for (const [rel, content] of changes) {
    try {
      const original = originals.get(rel)
      if (original === undefined) {
        workspaceFile(workspacePath, rel, 'createExclusive', content)
      } else {
        const digest = createHash('sha256').update(original).digest('hex')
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

export async function runOpenRouterTurn(options: {
  key: string
  model: string
  review: boolean
  prompt: string
  workspacePath: string
  contractPath: string
  signal: AbortSignal
}): Promise<string> {
  const { key, model, prompt, workspacePath, contractPath, signal } = options
  if (!key || !validateModelId(model, 'openrouter')) throw new Error('Save an OpenRouter key and choose a model ID first.')

  const messages: Message[] = []
  async function complete(): Promise<string> {
    const reply = await request(key, 'chat/completions', { model, messages }, signal)
    signal.throwIfAborted()
    const choice = reply?.choices?.[0]
    if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string' || !choice.message.content.trim()) {
      throw new Error('OpenRouter did not return a complete text response. Check the model and its output limit.')
    }
    return choice.message.content
  }

  if (options.review) {
    messages.push({ role: 'user', content: redactSecrets(prompt) })
    return complete()
  }

  function list(dir: string) {
    const names: string[] = JSON.parse(workspaceFile(workspacePath, dir, 'list'))
    return names.filter(name => allowedSourcePath(dir === '.' ? name : dir + '/' + name, contractPath)).slice(0, 1000)
  }

  messages.push({ role: 'system', content: editInstructions }, {
    role: 'user', content: redactSecrets(prompt + '\nWorkspace root: ' + JSON.stringify(list('.')))
  })
  const originals = new Map<string, string>()
  let contextSize = 0
  for (let round = 0; round < 16; round++) {
    const answer = await complete()
    let action
    try {
      action = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    } catch {
      throw new Error('OpenRouter returned invalid edit JSON. Retry or choose another model.')
    }
    if (typeof action?.error === 'string') throw new Error('OpenRouter could not complete the turn: ' + redactSecrets(action.error).slice(0, 200))
    if (Array.isArray(action?.edits)) {
      return applyEdits(workspacePath, contractPath, originals, action.edits, signal)
    }

    const dirs = action?.list ?? []
    const files = action?.read ?? []
    if (!Array.isArray(dirs) || !Array.isArray(files) || dirs.length + files.length === 0 || dirs.length + files.length > 32) {
      throw new Error('OpenRouter returned an invalid workspace context request.')
    }
    const context: { path: string; content: string | string[] }[] = []
    for (const dir of dirs) {
      const rel = dir === '.' ? '.' : sourcePath(dir, contractPath)
      try {
        context.push({ path: rel, content: list(rel) })
      } catch {
        context.push({ path: rel, content: 'Directory unavailable.' })
      }
    }
    for (const file of files) {
      const rel = sourcePath(file, contractPath)
      let content: string
      try {
        content = workspaceFile(workspacePath, rel, 'read')
      } catch {
        context.push({ path: rel, content: 'File unavailable.' })
        continue
      }
      if (content.includes('\u0000') || content.includes('\uFFFD')) throw new Error('Expected a UTF-8 source file: ' + rel)
      contextSize += content.length
      if (contextSize > 1_000_000) throw new Error('The requested source exceeds the OpenRouter turn context limit.')
      originals.set(rel, content)
      context.push({ path: rel, content: redactSecrets(content) })
    }
    messages.push({ role: 'assistant', content: answer }, { role: 'user', content: JSON.stringify(context) })
  }
  throw new Error('OpenRouter reached the context request limit before returning edits.')
}
