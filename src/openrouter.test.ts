import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { getOpenRouterModels, getOpenRouterUsage, runOpenRouterTurn, type OpenRouterTurnUsage } from './openrouter'

test('key usage distinguishes zero spending, missing fields, and monthly limits', async () => {
  const originalFetch = globalThis.fetch
  let data: object = { usage: 8.4, usage_monthly: 2.53, limit: 10, limit_reset: 'monthly' }
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://openrouter.ai/api/v1/key')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-key')
    return Response.json({ data })
  }
  try {
    assert.deepEqual(await getOpenRouterUsage('test-key'), { total: 8.4, monthly: 2.53, monthlyLimit: 10 })
    data = { usage: 8.4, usage_monthly: 0, limit: 10, limit_reset: 'weekly' }
    assert.deepEqual(await getOpenRouterUsage('test-key'), { total: 8.4, monthly: 0, monthlyLimit: null })
    data = { usage: 8.4 }
    assert.deepEqual(await getOpenRouterUsage('test-key'), { total: 8.4, monthly: null, monthlyLimit: null })
    data = {}
    await assert.rejects(getOpenRouterUsage('test-key'), /did not report spending/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('OpenRouter catalog comes from the configured key and preserves model variants', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://openrouter.ai/api/v1/models/user')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-key')
    return Response.json({ data: [{ id: 'new/model:free', name: 'New model' }, { id: 'bad model' }] })
  }
  try {
    assert.deepEqual(await getOpenRouterModels('test-key'), [{ id: 'new/model:free', label: 'New model' }])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('model edits cannot escape the workspace, overwrite unseen files, or discard concurrent edits', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-router-edits-'))
  const source = path.join(root, 'app.ts')
  const originalFetch = globalThis.fetch
  let getAction: () => object = () => ({})
  globalThis.fetch = async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(getAction()) } }]
  })
  const run = () => runOpenRouterTurn({
    key: 'test-key', model: 'sample/new-model', workspacePath: root, contractPath: 'task.relay.md',
    prompt: 'Edit app.ts.', review: false, signal: new AbortController().signal
  })
  try {
    writeFileSync(source, 'original')
    for (const file of ['../outside', '.git/config', '.orca/relay/task.turn.md', 'task.relay.md']) {
      getAction = () => ({ edits: [{ path: file, before: null, after: 'change' }] })
      await assert.rejects(run(), /unavailable workspace path/)
    }
    for (const file of ['.envrc', '.netrc', '.git-credentials', 'nested/.docker/config.json']) {
      getAction = () => ({ read: [file] })
      await assert.rejects(run(), /unavailable workspace path/)
      getAction = () => ({ search: { text: 'test', paths: [file] } })
      await assert.rejects(run(), /unavailable workspace path/)
    }
    getAction = () => ({ edits: [{ path: 'app.ts', before: null, after: 'overwritten' }] })
    await assert.rejects(run(), /Could not save/)
    assert.equal(readFileSync(source, 'utf8'), 'original')

    getAction = () => {
      getAction = () => {
        writeFileSync(source, 'changed outside the turn')
        return { edits: [{ path: 'app.ts', before: 'original', after: 'model edit' }] }
      }
      return { read: ['app.ts'] }
    }
    await assert.rejects(run(), /changed during the OpenRouter turn/)
    assert.equal(readFileSync(source, 'utf8'), 'changed outside the turn')
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})

test('OpenRouter searches named files and uses checked, redacted line-range reads to edit them', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-router-context-'))
  const file = path.join(root, 'app.ts')
  const privateValue = 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    assert.equal(JSON.stringify(body).includes(privateValue), false)
    const lastMessage = body.messages.at(-1).content
    let action: object
    switch (requests++) {
      case 0:
        action = { search: { text: 'needle', paths: ['app.ts'] } }
        break
      case 1: {
        const [{ search }] = JSON.parse(lastMessage)
        assert.equal(search.truncated, true)
        assert.equal(search.matches.length, 20)
        assert.deepEqual(search.matches[0], { path: 'app.ts', line: 4, text: 'const needle = 1' })
        assert.equal(lastMessage.includes('unrequested file contents'), false)
        action = { read: [{ path: 'app.ts', startLine: 3, endLine: 4 }] }
        break
      }
      default:
        assert.deepEqual(JSON.parse(lastMessage), [{
          path: 'app.ts', startLine: 3, totalLines: 25, content: '[REDACTED_SECRET]\nconst needle = 1'
        }])
        action = { edits: [{ path: 'app.ts', before: 'const needle = 1', after: 'const needle = 2' }] }
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(action) } }] })
  }
  try {
    const source = ['unrelated prefix', 'Authorization: Bearer', privateValue, 'const needle = 1',
      ...Array.from({ length: 21 }, () => '// needle')].join('\r\n')
    writeFileSync(file, source)
    writeFileSync(path.join(root, 'unrequested.ts'), 'needle in unrequested file contents')
    assert.equal(await runOpenRouterTurn({
      key: 'test-key', model: 'sample/new-model', workspacePath: root, contractPath: 'task.relay.md',
      prompt: 'Edit app.ts.', review: false, signal: new AbortController().signal
    }), 'Updated 1 file.')
    assert.equal(requests, 3)
    assert.equal(readFileSync(file, 'utf8'), source.replace('const needle = 1', 'const needle = 2'))
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})

test('OpenRouter can correct malformed actions and non-unique edits in the same turn', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-router-correction-'))
  const file = path.join(root, 'app.ts')
  const original = 'first = repeat;\nsecond = repeat;\n'
  const originalFetch = globalThis.fetch
  let calls = 0
  const usages: OpenRouterTurnUsage[] = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    assert.deepEqual(body.usage, { include: true })
    assert.equal(readFileSync(file, 'utf8'), original)
    const lastMessage = body.messages.at(-1).content
    const actions = [
      '{not json}',
      JSON.stringify({ read: ['app.ts'] }),
      JSON.stringify({ edits: [{ path: 'app.ts', before: 'repeat', after: 'changed' }] }),
      JSON.stringify({ edits: [{ path: 'app.ts', before: 'second = repeat;', after: 'second = changed;' }] })
    ]
    if (calls === 1) assert.match(lastMessage, /invalid edit JSON/)
    if (calls === 3) assert.match(lastMessage, /did not match unique text/)
    const content = actions[calls++]
    assert.ok(content)
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { content } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0 }
    })
  }
  try {
    writeFileSync(file, original)
    assert.equal(await runOpenRouterTurn({
      key: 'test-key', model: 'sample/new-model', workspacePath: root, contractPath: 'task.relay.md',
      prompt: 'Edit app.ts.', review: false, signal: new AbortController().signal,
      onUsage: usage => usages.push(usage)
    }), 'Updated 1 file.')
    assert.deepEqual(usages, [{ responses: 4, promptTokens: 40, completionTokens: 20, cost: 0 }])
    assert.equal(readFileSync(file, 'utf8'), 'first = repeat;\nsecond = changed;\n')

    calls = 0
    globalThis.fetch = async () => {
      calls++
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'still not JSON' } }] })
    }
    await assert.rejects(runOpenRouterTurn({
      key: 'test-key', model: 'sample/new-model', workspacePath: root, contractPath: 'task.relay.md',
      prompt: 'Edit app.ts.', review: false, signal: new AbortController().signal
    }), /invalid edit JSON/)
    assert.equal(calls, 3)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})

test('OpenRouter reports partial writes without retrying the edit batch', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-router-partial-'))
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ edits: [
      { path: 'created.ts', before: null, after: 'created' },
      { path: 'existing.ts', before: null, after: 'overwrite attempt' }
    ] }) } }] })
  }
  try {
    writeFileSync(path.join(root, 'existing.ts'), 'original')
    await assert.rejects(runOpenRouterTurn({
      key: 'test-key', model: 'sample/new-model', workspacePath: root, contractPath: 'task.relay.md',
      prompt: 'Create an example file.', review: false, signal: new AbortController().signal
    }), /Could not save existing\.ts\. Files already saved this turn: created\.ts/)
    assert.equal(calls, 1)
    assert.equal(readFileSync(path.join(root, 'created.ts'), 'utf8'), 'created')
    assert.equal(readFileSync(path.join(root, 'existing.ts'), 'utf8'), 'original')
  } finally {
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
})
