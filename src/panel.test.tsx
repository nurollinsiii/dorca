import { assert, mockHost, mount, test } from 'orca/testing'
import * as panelModule from './panel'
import { createDefaultRelayContract } from './relay-format'

test('renders Agent Relay pipeline card and triggers worker actions from panel controls', async () => {
  const contract = createDefaultRelayContract({
    id: 'relay-ui',
    title: 'Fix OAuth Race',
    phase: 'review',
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
    lastTestRun: null,
    lastGitDiffSummary: '1 changed file(s)',
    busy: false,
    lastNotice: null,
    lastError: null
  }

  let acceptCalls = 0
  let configUpdates = 0
  const host = mockHost({
    requests: {
      'relay.getState': () => statePayload,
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

  await panel.select({ label: 'Implement Mode' }, 'headless')
  await panel.toggle({ label: 'Auto-Review when Implement finishes' })
  await panel.type({ label: 'Test Command' }, 'php artisan test', { replace: true, submit: true })
  assert.equal(configUpdates, 3)

  await panel.press({ text: 'Accept' })
  assert.equal(acceptCalls, 1)
  assert.ok(panel.find({ text: 'Accepted' }))
  assert.ok(panel.find({ type: 'Callout', text: /Commit Handoff/ }))
  assert.ok(panel.find({ text: /feat: Fix OAuth Race/ }))
  await panel.unmount()
})
