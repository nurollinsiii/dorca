import { canReplanWithFindings, type PlanningProgress } from '../planning'
import type { ActiveSessionInfo, ContractOperation, RelayPluginState } from '../protocol'
import { DEFAULT_GOAL_PLACEHOLDER, validateContractForImplement, type RelayContract } from '../relay-format'

export const WORKFLOW_STEPS = [
  ['goal', 'Goal'],
  ['plan', 'Planning'],
  ['approve', 'Plan approval'],
  ['implement', 'Implement'],
  ['review', 'Review'],
  ['fix', 'Fix'],
  ['gate', 'Human gate']
] as const

export type WorkflowStep = typeof WORKFLOW_STEPS[number][0]
export type WorkflowAction = 'goal' | 'edgeCases' | 'runPlanning' | 'plan' | 'runImplement' | 'runReview' |
  'fullTests' | 'verification' | 'fix' | 'replan' | 'capture' | 'openSession' | 'accept' | 'refresh'

export interface EditorContractTarget {
  workspaceId: string
  relativePath: string
  relayId: string
}

export function findEditorContractTarget(contract: RelayContract, state: RelayPluginState): EditorContractTarget | null {
  const { workspaceId, activeRelativePath, activeContract, contracts } = state
  const matches = contracts.filter(entry => entry.id === contract.id)
  if (!workspaceId || !activeRelativePath || !activeContract || activeContract.id !== contract.id ||
      matches.length !== 1 || matches[0]?.relativePath !== activeRelativePath) return null
  // Older files can omit updatedAt, which the parser fills independently in each process.
  if (JSON.stringify({ ...contract, updatedAt: '' }) !== JSON.stringify({ ...activeContract, updatedAt: '' })) return null
  return { workspaceId, relativePath: activeRelativePath, relayId: contract.id }
}

export function matchesEditorContractTarget(target: EditorContractTarget | null, state: RelayPluginState | null): boolean {
  return Boolean(target && state && state.workspaceId === target.workspaceId &&
    state.activeRelativePath === target.relativePath && state.activeContract?.id === target.relayId)
}

interface WorkflowContext {
  planning?: PlanningProgress
  requiresPlanning: boolean
  operation?: ContractOperation
  session?: ActiveSessionInfo | null
  busyElsewhere?: boolean
  needsSavedTarget?: boolean
  readOnly?: boolean
  verificationReady?: boolean
  fullSuitePassed?: boolean
  error?: string | null
}

export interface WorkflowView {
  step: WorkflowStep
  tone: 'working' | 'attention' | 'stopped' | 'complete'
  title: string
  detail?: string
  action?: [WorkflowAction, string]
}

const RUNNING: Record<ContractOperation['kind'], [WorkflowStep, string]> = {
  plan: ['plan', 'Planning is running'],
  implement: ['implement', 'Implementation is running'],
  review: ['review', 'Review is running'],
  fix: ['fix', 'Fix is running'],
  verify: ['review', 'Verification is running'],
  replan: ['plan', 'Collecting findings for planning']
}

export function getWorkflowView(contract: RelayContract, context: WorkflowContext): WorkflowView {
  const { planning, operation, session } = context
  const phase = contract.phase === 'accepted' ? 'gate' : contract.phase
  const step: WorkflowStep = phase === 'plan' && planning?.status === 'ready' ? 'approve' : phase
  const sessionIsActive = session?.mode === 'interactive' && session.role === phase && Boolean(session.terminalId)
  const testFailed = /^FAIL\b/i.test(contract.lastTestStatus)
  const canFix = Boolean(contract.review.counterexample && contract.fixRound < contract.maxFixRounds)
  const replanAction: [WorkflowAction, string] = ['replan', canReplanWithFindings(contract) ? 'Replan with Findings' : 'Replan']
  const reviewAction: [WorkflowAction, string] = context.verificationReady === false
    ? ['verification', 'Set up verification'] : ['runReview', 'Run Read-Only Review']

  if (context.readOnly) return { step, tone: 'attention', title: 'Read-only contract', detail: 'Open an editable workspace to continue.' }
  if (operation?.state === 'running' || planning?.status === 'running') {
    const [runningStep, title] = RUNNING[operation?.kind ?? 'plan']
    if (planning?.status === 'running' && planning.currentAgent && (operation?.kind ?? 'plan') === 'plan') {
      const started = planning.startedAt ? new Date(planning.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : undefined
      const detail = [`Turn ${planning.contributions.length + 1} of ${planning.totalTurns}`,
        planning.currentAgent.model || planning.currentAgent.harness, started && `Started ${started}`].filter(Boolean).join(' · ')
      return { step: 'plan', tone: 'working', title: planning.currentActivity || title, detail }
    }
    return { step: runningStep, tone: 'working', title }
  }
  if (context.busyElsewhere) return { step, tone: 'attention', title: 'Dorca is working on another contract', detail: 'Open that contract to view or stop its run.' }
  if (sessionIsActive && session.state === 'working') {
    const [runningStep, title] = RUNNING[session.role]
    return { step: runningStep, tone: 'working', title, action: ['openSession', 'Open agent tab'] }
  }
  if (sessionIsActive && session.awaitingHandoff) {
    return { step, tone: 'attention', title: 'Waiting for the writer’s handoff',
      detail: 'The writer must finish its edits and record the handoff from its turn instructions before review.',
      action: ['openSession', 'Open agent tab'] }
  }
  if (sessionIsActive && (session.state === 'waiting' || session.state === 'blocked')) {
    return { step, tone: 'attention', title: 'Agent needs your input', detail: 'Continue in the Orca agent tab.', action: ['openSession', 'Open agent tab'] }
  }
  if (contract.phase === 'accepted') return { step: 'gate', tone: 'complete', title: 'Contract accepted', detail: 'The commit message is in Commit Handoff.' }
  if (context.needsSavedTarget && (phase !== 'plan' || (contract.goal.trim() && contract.goal.trim() !== DEFAULT_GOAL_PLACEHOLDER))) {
    return { step, tone: 'attention', title: 'Check this saved contract',
      detail: 'Save the contract and focus its Orca workspace, then check the saved file. Each contract in the workspace needs a unique Relay ID.',
      action: ['refresh', 'Check saved contract'] }
  }
  if (operation?.kind === 'verify') {
    return { step: 'review', tone: 'stopped',
      title: operation.state === 'stopped' ? 'Verification stopped' : 'Verification failed',
      detail: context.error ?? 'Check the verification details before continuing.', action: ['verification', 'Check verification'] }
  }

  if (phase === 'plan') {
    if (!contract.goal.trim() || contract.goal.trim() === DEFAULT_GOAL_PLACEHOLDER) {
      return { step: 'goal', tone: 'attention', title: 'Describe your goal', detail: 'A rough idea is enough to get started.', action: ['goal', 'Write goal'] }
    }
    if (planning?.status === 'clarification') {
      return { step: 'plan', tone: 'attention', title: 'Planning needs your answer', detail: 'Answer the draft questions to continue the planning run.', action: ['plan', 'Answer questions'] }
    }
    if (planning?.status === 'ready') {
      const hasQuestions = Boolean(planning.contributions.at(-1)?.proposal?.openQuestions.length)
      return { step: 'approve', tone: 'attention', title: hasQuestions ? 'Decisions before approval' : 'Plan ready for approval',
        detail: hasQuestions ? 'Answer the open questions and refine the plan.' : 'Read the proposal, choose the fields to apply, and approve it.',
        action: ['plan', hasQuestions ? 'Review questions' : 'Review proposed plan'] }
    }
    if (context.requiresPlanning && planning?.status !== 'approved') {
      const paused = planning?.status === 'paused'
      const error = planning?.error ?? context.error
      return { step: 'plan', tone: error || operation?.state === 'stopped' ? 'stopped' : 'attention',
        title: paused ? 'Planning paused' : 'Ready to plan', detail: error ?? (paused ? 'Continue from the last completed turn.' : 'Dorca will inspect the repository and propose the scope and edge cases.'),
        action: ['runPlanning', paused ? 'Resume Planning' : 'Run Planning'] }
    }
  }

  const ended = operation?.state === 'stopped' || operation?.state === 'failed'
  const sessionEnded = session?.state === 'canceled' || (session?.mode === 'headless' && session.state === 'blocked')
  const endedKind = ended ? operation?.kind : sessionEnded ? session?.role : undefined
  if (endedKind) {
    const stopped = operation?.state === 'stopped' || session?.state === 'canceled'
    const retry: Record<ContractOperation['kind'], [WorkflowAction, string]> = {
      plan: ['runPlanning', 'Resume Planning'],
      implement: ['runImplement', 'Retry Implement'],
      review: context.verificationReady === false ? reviewAction : ['runReview', 'Retry Review'],
      verify: ['verification', 'Check verification'],
      fix: phase === 'fix' ? reviewAction : canFix ? ['fix', 'Retry Fix'] : replanAction,
      replan: ['replan', 'Retry Replan']
    }
    return { step: RUNNING[endedKind][0], tone: 'stopped', title: stopped ? 'Run stopped' : 'Run needs attention',
      detail: context.error ?? (stopped ? 'Choose when to continue.' : 'Check the run details before retrying.'), action: retry[endedKind] }
  }

  if (phase === 'plan') {
    const validation = validateContractForImplement(contract)
    if (!validation.ok) return { step: 'goal', tone: 'attention', title: 'Add an edge case', detail: validation.errors.join(' '), action: ['edgeCases', 'Add edge case'] }
    return { step: 'implement', tone: context.error ? 'stopped' : 'attention', title: 'Ready to implement', detail: context.error ?? undefined, action: ['runImplement', 'Run Implement'] }
  }
  if (phase !== 'fix' && contract.review.verdict === 'FAIL' && (phase === 'review' || phase === 'gate')) {
    return { step: canFix ? 'fix' : phase, tone: 'stopped', title: 'Review failed',
      detail: context.error ?? (contract.review.summary || 'Inspect the review findings before continuing.'),
      action: canFix ? ['fix', contract.review.findings ? 'Fix blocking findings' : 'Convert Counterexample & Fix'] : replanAction }
  }
  if (phase === 'review' && session?.role === 'review' && session.mode === 'interactive' && session.terminalId) {
    return { step: 'review', tone: context.error ? 'stopped' : 'attention', title: 'Capture the review verdict',
      detail: context.error ?? 'Read the verdict from the completed reviewer tab.', action: ['capture', 'Capture Verdict'] }
  }
  if (testFailed && (phase === 'review' || phase === 'gate')) {
    return { step: 'review', tone: 'stopped', title: 'Verification failed', detail: 'Check the test result before continuing.', action: ['verification', 'Check verification'] }
  }
  if (phase === 'gate' || (phase === 'review' && contract.review.verdict === 'PASS' && !context.requiresPlanning)) {
    if (context.fullSuitePassed === false) return { step: 'gate', tone: 'attention', title: 'Run the full suite before acceptance',
      detail: 'Review is complete. Verify the full contract command to open the human gate.', action: ['fullTests', 'Run full suite'] }
    return { step: 'gate', tone: context.error ? 'stopped' : 'attention', title: 'Ready for your decision',
      detail: context.error ?? 'Read the verdict and verification result before accepting.', action: ['accept', 'Accept'] }
  }
  return { step: 'review', tone: context.error ? 'stopped' : 'attention',
    title: context.verificationReady === false ? 'Verification needs approval' : 'Ready for read-only review',
    detail: context.error ?? (context.verificationReady === false ? 'Approve the saved test command for this workspace.' : 'Dorca will check the changes and run verification.'),
    action: reviewAction }
}
