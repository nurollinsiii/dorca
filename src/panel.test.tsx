import { assert, mockHost, mount, test } from 'orca/testing'
import * as panelModule from './panel'
import { createDefaultRelayContract } from './relay-format'

test('renders Agent Relay pipeline card and triggers worker actions from panel controls', async () => {
  const contract = createDefaultRelayContract({
    id: 'relay-ui',
    title: 'Fix OAuth Race',
    phase: 'review',
    lastTestStatus: 'PASS full (exit 0) @ 2026-12-04T12:00:00.000Z',
    fixRound: 0,
    maxFixRounds: 1,
    goal: 'Deduplicate concurrent token refreshes.',
    edgeCases: [{ text: 'Two concurrent calls perform one HTTP refresh', checked: false }],
    review: {
      verdict: 'FAIL',
      summary: 'Mutex was not cleared on error.',
      evidence: 'src/auth.ts:33',
      counterexample: {
        input: '500 then retry',
        expected: 'Retry makes new request',
        actual: 'Rejects immediately',
        fileHint: 'src/auth.ts:33',
        convertedToTest: false
      }
    }
  })

  const statePayload = {
    workspaceId: 'ws-1',
    workspaceName: 'repo',
    workspacePath: 'C:/Repos/repo',
    branch: 'feat/oauth',
    contracts: [
      {
        id: contract.id,
        title: contract.title,
        relativePath: 'oauth.relay.md',
        phase: contract.phase,
        fixRound: contract.fixRound,
        maxFixRounds: contract.maxFixRounds,
        updatedAt: contract.updatedAt
      }
    ],
    activeRelativePath: 'oauth.relay.md',
    activeContract: contract,
    harnesses: [
      {
        id: 'antigravity' as const,
        label: 'Antigravity (agy)',
        installed: true,
        executablePath: 'agy.exe',
        supportsLaunchModelFlag: true,
        supportsEffortFlag: true,
        supportsHeadlessJson: true
      }
    ],
    modelsByHarness: {},
    activeSession: null,
    lastTestRun: { command: 'php artisan test', ranAt: '2026-12-04T12:00:00.000Z', passed: true, exitCode: 0,
      outputExcerpt: '', contractId: contract.id, relativePath: 'oauth.relay.md' },
    lastGitDiffSummary: '1 changed file(s)',
    busy: false,
    lastNotice: null,
    lastError: null
  }

  let acceptCalls = 0
  let configUpdates = 0
  let stateRequests = 0
  const host = mockHost({
    requests: {
      'relay.getState': () => {
        stateRequests++
        return statePayload
      },
      'relay.updateContractConfig': (input) => {
        configUpdates += 1
        return {
          ok: true,
          message: 'Updated Relay agent/test configuration.',
          state: {
            ...statePayload,
            activeContract: {
              ...contract,
              ...(input && typeof input === 'object' && 'implementMode' in input && input.implementMode
                ? { implementMode: input.implementMode as 'interactive' | 'headless' }
                : {}),
              ...(input && typeof input === 'object' && 'autoReview' in input
                ? { autoReview: Boolean(input.autoReview) }
                : {}),
              ...(input && typeof input === 'object' && 'testCommand' in input && input.testCommand
                ? { testCommand: String(input.testCommand) }
                : {})
            }
          }
        }
      },
      'relay.gateDecision': () => {
        acceptCalls += 1
        return {
          ok: true,
          message: 'Relay contract accepted!',
          state: {
            ...statePayload,
            suggestedCommitMessage: 'feat: Fix OAuth Race\n\nTests: PASS',
            activeContract: { ...contract, phase: 'accepted' as const }
          }
        }
      }
    }
  })

  const panel = await mount(panelModule, { host })
  assert.equal(panel.errors.length, 0)
  assert.equal(panel.warnings.length, 0)
  assert.equal(panel.refusals.length, 0)
  assert.ok(panel.find({ text: 'Fix OAuth Race (Review)' }))
  assert.ok(panel.find({ text: 'Verdict: FAIL' }))
  await panel.emit('agent.status.changed', { workspaceId: 'ws-1', paneKey: 'other-agent', state: 'working', receivedAt: Date.now() })
  await panel.emit('workspace.changed', { context: null })
  assert.equal(stateRequests, 1, 'Only mounting the sidebar should request state')

  await panel.select({ label: 'Implement Mode' }, 'headless')
  await panel.toggle({ label: 'Auto-Review after Implement or Fix' })
  await panel.type({ label: 'Test Command' }, 'php artisan test', { replace: true, submit: true })
  assert.equal(configUpdates, 3)

  await panel.press({ text: 'Accept' })
  assert.equal(acceptCalls, 1)
  assert.ok(panel.find({ text: 'Accepted' }))
  assert.ok(panel.find({ type: 'Callout', text: /Commit Handoff/ }))
  assert.ok(panel.find({ text: /feat: Fix OAuth Race/ }))
  await panel.unmount()
})

test('OpenRouter key entry uses encrypted secrets and displays monthly key spending', async () => {
  const key = 'sk-or-v1-offline-panel-test-key'
  const host: ReturnType<typeof mockHost> = mockHost({
    requests: {
      'relay.getState': () => ({
        workspaceId: null, workspaceName: null, workspacePath: null, branch: null,
        contracts: [], activeContract: null, activeRelativePath: null, harnesses: [],
        modelsByHarness: {}, activeSession: null, lastTestRun: null, lastGitDiffSummary: '',
        busy: false, lastNotice: null, lastError: null
      }),
      'relay.openRouterUsage': () => ({
        configured: Boolean(host.data().secrets.openrouterApiKey),
        usage: host.data().secrets.openrouterApiKey ? { total: 9, monthly: 2.53, monthlyLimit: 20 } : null
      })
    }
  })
  const panel = await mount(panelModule, { host })
  try {
    await panel.toggle({ type: 'Collapsible' })
    assert.equal(panel.find({ label: 'OpenRouter API key' })?.props.type, 'password')
    await panel.type({ label: 'OpenRouter API key' }, key)
    await panel.press({ text: 'Save key' })
    assert.equal(host.data().secrets.openrouterApiKey, key)
    assert.ok(panel.find({ text: '$2.53 of $20.00 spent this month' }))
    assert.ok(!JSON.stringify([panel.persisted, panel.tree(), host.data().settings]).includes(key))
    await panel.press({ text: 'Remove key' })
    assert.equal(host.data().secrets.openrouterApiKey, undefined)
    assert.equal(panel.find({ text: '$2.53 of $20.00 spent this month' }), null)
  } finally {
    await panel.unmount()
  }
})

test('panel can select a discovered OpenRouter model and submit an unlisted ID independently per role', async () => {
  const contract = createDefaultRelayContract({
    id: 'choose-model',
    implementer: { harness: 'openrouter', model: 'first/coder', effort: 'default' },
    reviewer: { harness: 'openrouter', model: 'first/reviewer', effort: 'default' }
  })
  const state = {
    workspaceId: 'ws', workspaceName: 'repo', workspacePath: '/repo', branch: null,
    activeRelativePath: 'choose-model.relay.md', activeContract: contract, contracts: [], harnesses: [],
    modelsByHarness: {}, activeSession: null, lastTestRun: null, lastGitDiffSummary: '',
    busy: false, lastError: null, lastNotice: null
  }
  const host = mockHost({
    requests: {
      'relay.getState': () => state,
      'relay.discoverModels': { harness: 'openrouter', models: [{ id: 'new/coder:free', label: 'New Coder' }] },
      'relay.updateContractConfig': (input) => {
        if (input.implementer?.model) contract.implementer.model = input.implementer.model
        if (input.reviewer?.model) contract.reviewer.model = input.reviewer.model
        return { ok: true, message: 'Model saved.', state }
      }
    }
  })
  const panel = await mount(panelModule, { host })
  try {
    const implementerPicker = { type: 'Select', label: 'Implementer matching models' }
    await panel.press({ text: 'Browse models', type: 'Button' })
    assert.deepEqual(panel.errors, [])
    assert.deepEqual(panel.warnings, [])
    assert.ok(panel.find(implementerPicker), 'Browsing should display the implementer catalog')
    await panel.select(implementerPicker, 'new/coder:free')
    assert.equal(contract.implementer.model, 'new/coder:free')
    assert.equal(contract.reviewer.model, 'first/reviewer')
    await panel.type({ label: 'Reviewer OpenRouter model ID' }, '@preset/private-review', { replace: true, submit: true })
    assert.equal(contract.reviewer.model, '@preset/private-review')
    assert.equal(contract.implementer.model, 'new/coder:free')
  } finally {
    await panel.unmount()
  }
})
