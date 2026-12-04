import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { getOpenRouterModels, getOpenRouterUsage, runOpenRouterTurn } from './openrouter'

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
