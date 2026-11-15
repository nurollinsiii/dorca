import { defineCheck } from 'orca/testing'

const demoReviewFailState = {
  workspaceId: 'ws-demo',
  workspaceName: 'agent-relay',
  workspacePath: 'C:/Repos/demo',
  branch: 'feat/pkce-refresh',
  contracts: [
    {
      id: 'relay-pkce',
      title: 'Add OAuth PKCE refresh mutex',
      relativePath: 'pkce.relay.md',
      phase: 'review' as const,
      fixRound: 0,
      maxFixRounds: 1 as const,
      updatedAt: '2026-11-15T15:00:00.000Z'
    }
  ],
  activeRelativePath: 'pkce.relay.md',
  activeContract: {
    relayVersion: 1 as const,
    id: 'relay-pkce',
    title: 'Add OAuth PKCE refresh mutex',
    phase: 'review' as const,
    fixRound: 0,
    maxFixRounds: 1 as const,
    implementMode: 'interactive' as const,
    reviewMode: 'headless' as const,
    autoReview: true,
    testCommand: 'npm test',
    lastTestStatus: 'FAIL (exit 1)',
    implementer: {
      harness: 'antigravity' as const,
      model: 'claude-sonnet-5-5-high',
      effort: 'high' as const
    },
    reviewer: {
      harness: 'antigravity' as const,
      model: 'gemini-4-hydrogen-high',
      effort: 'high' as const
    },
    updatedAt: '2026-11-15T15:00:00.000Z',
    goal: 'Serialize concurrent refresh requests so only 1 token rotation occurs.',
    scope: ['src/auth/token-manager.ts', 'test/token-manager.test.mjs'],
    edgeCases: [{ text: 'Two concurrent calls issue only 1 refresh request', checked: true }],
    review: {
      verdict: 'FAIL' as const,
      summary: 'In-flight promise is not cleared on rejection.',
      evidence: 'src/auth/token-manager.ts:42',
      counterexample: {
        input: 'First refresh fails with 503, second call runs 10ms later',
        expected: 'Second call initiates a fresh refresh request',
        actual: 'Second call awaits the cached rejected promise',
        fileHint: 'src/auth/token-manager.ts:42',
        convertedToTest: false
      }
    },
    handoffLog: ['Contract initialized.'],
    extraSections: []
  },
  harnesses: [
    {
      id: 'antigravity' as const,
      label: 'Antigravity (agy)',
      installed: true,
      executablePath: 'C:/Users/Charly/AppData/Local/agy/bin/agy.exe',
      supportsLaunchModelFlag: true,
      supportsEffortFlag: true,
      supportsHeadlessJson: true
    },
    {
      id: 'gemini' as const,
      label: 'Gemini CLI',
      installed: true,
      executablePath: 'C:/Users/Charly/AppData/Roaming/npm/gemini.cmd',
      supportsLaunchModelFlag: false,
      supportsEffortFlag: false,
      supportsHeadlessJson: true
    }
  ],
  modelsByHarness: {
    antigravity: [
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' }
    ]
  },
  activeSession: null,
  resumableSession: null,
  lastTestRun: {
    ranAt: '2026-11-15T15:00:00.000Z',
    command: 'npm test',
    exitCode: 1,
    passed: false,
    outputExcerpt: '1 failing test'
  },
  lastGitDiffSummary: '3 changed file(s) (1 out-of-scope)',
  scopeDrift: ['src/legacy/session-cache.ts'],
  suggestedCommitMessage: null,
  busy: false,
  lastNotice: 'Review completed with 1 structured counterexample.',
  lastError: null
}

const demoAcceptedState = {
  ...demoReviewFailState,
  contracts: [
    {
      id: 'relay-pkce',
      title: 'Add OAuth PKCE refresh mutex',
      relativePath: 'pkce.relay.md',
      phase: 'accepted' as const,
      fixRound: 1,
      maxFixRounds: 1 as const,
      updatedAt: '2026-11-15T15:12:00.000Z'
    }
  ],
  activeContract: {
    ...demoReviewFailState.activeContract,
    phase: 'accepted' as const,
    fixRound: 1,
    lastTestStatus: 'PASS (exit 0) @ 2026-11-15T15:11:00.000Z',
    review: {
      verdict: 'PASS' as const,
      summary: 'Concurrent refresh calls share a single in-flight rotation and clear rejected promises properly.',
      evidence: 'npm test: 14/14 passing; verified src/auth/token-manager.ts',
      counterexample: null
    }
  },
  lastTestRun: {
    ranAt: '2026-11-15T15:11:00.000Z',
    command: 'npm test',
    exitCode: 0,
    passed: true,
    outputExcerpt: '14 tests passed'
  },
  lastGitDiffSummary: '2 changed file(s)',
  scopeDrift: [],
  suggestedCommitMessage:
    'feat: Add OAuth PKCE refresh mutex\n\nConcurrent refresh calls share a single in-flight rotation and clear rejected promises properly.\n\nTests: PASS (exit 0)',
  lastNotice: 'Relay contract accepted! Cleaned up temporary turn prompt.'
}

export default defineCheck({
  emptyWorkspace: {},
  activeContractReviewFail: {
    requests: {
      'relay.getState': () => demoReviewFailState
    },
    persisted: {
      plugin: {
        panelState: demoReviewFailState
      }
    }
  },
  acceptedCommitHandoff: {
    requests: {
      'relay.getState': () => demoAcceptedState
    },
    persisted: {
      plugin: {
        panelState: demoAcceptedState
      }
    }
  }
})
