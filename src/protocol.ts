import type { OpenRouterUsage } from './openrouter'
import type { HarnessInfo, ModelOption, RelayTurnRole } from './harnesses'
import type { RelayContract, RelayPhase, ReviewVerdict } from './relay-format'
import type { EffortLevel, ExecutionMode, HarnessId, MaxFixRounds } from './security'
import type { PlanningAnswer, PlanningProgress, ProposedField } from './planning'

export const OPENROUTER_SECRET = 'openrouterApiKey'

export type GateDecision = 'accept' | 'replan' | 'replanWithFindings' | 'resumeSession'

export interface ContractFileSummary {
  id: string
  title: string
  relativePath: string
  phase: RelayPhase
  fixRound: number
  maxFixRounds: number
  updatedAt: string
}

export interface ActiveSessionInfo {
  role: RelayTurnRole
  harness: HarnessId
  model: string
  mode: 'interactive' | 'headless'
  terminalId: string | null
  sessionId: string | null
  state: 'working' | 'waiting' | 'blocked' | 'canceled' | 'done' | 'idle'
  startedAt: number
  awaitingHandoff?: boolean
}

export interface ContractOperation {
  kind: 'plan' | 'implement' | 'review' | 'fix' | 'verify' | 'replan'
  state: 'running' | 'stopped' | 'failed'
}

export interface TestRunResult {
  ranAt: string
  command: string
  exitCode: number | null
  passed: boolean
  outputExcerpt: string
  kind?: 'focused' | 'full'
  superseded?: boolean
  failedTestIds?: string[]
  failureListComplete?: boolean
  contractId?: string
  relativePath?: string
}

export interface VerificationApproval {
  mode: 'docker' | 'local'
  command: string
  focusedCommand?: string
  source: 'workspace' | 'settings'
}

export interface RelayApproveVerificationInput {
  workspaceId: string
  workspacePath: string
  relativePath: string
  relayId: string
  command: string
  focusedCommand?: string
  mode: VerificationApproval['mode']
}

export interface RelayPluginState {
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  branch: string | null
  contracts: ContractFileSummary[]
  activeRelativePath: string | null
  activeContract: RelayContract | null
  harnesses: HarnessInfo[]
  modelsByHarness: Partial<Record<HarnessId, ModelOption[]>>
  activeSession: ActiveSessionInfo | null
  resumableSession?: ActiveSessionInfo | null
  operation?: ContractOperation
  canStopInteractive?: boolean
  lastTestRun: TestRunResult | null
  verificationApproval?: VerificationApproval
  lastGitDiffSummary: string
  scopeDrift?: string[]
  planningProgress?: PlanningProgress
  suggestedCommitMessage?: string | null
  busy: boolean
  backgroundTurnElsewhere?: boolean
  lastNotice: string | null
  lastError: string | null
}

export interface RelayContractActionInput {
  /** Return when the background turn starts. Progress and completion arrive as panel events. */
  background?: boolean
  relayId?: string
  workspaceId?: string
  relativePath?: string
  contract?: RelayContract
  rawMarkdown?: string
  editorDocument?: { sha256: string; edit?: { start: number; end: number; text: string } }
}

export interface RelayRunPlanningInput extends RelayContractActionInput {
  feedback?: string
  answers?: PlanningAnswer[]
  proposalToken?: string
}

export interface RelayApprovePlanInput extends RelayContractActionInput {
  proposalToken?: string
  proposedFields?: ProposedField[]
}

export interface RelayCreateContractInput {
  fileName?: string
  title?: string
}

export interface RelayDiscoverModelsInput {
  harness: HarnessId
}

export interface RelayCaptureVerdictInput extends RelayContractActionInput {
  rawText?: string
  verdict?: ReviewVerdict
}

export interface RelayGateDecisionInput extends RelayContractActionInput {
  decision: GateDecision
}

export interface RelayAgentConfigPatch {
  harness?: HarnessId
  model?: string
  effort?: EffortLevel
}

export interface RelayUpdateContractConfigInput extends RelayContractActionInput {
  implementer?: RelayAgentConfigPatch
  reviewer?: RelayAgentConfigPatch
  implementMode?: ExecutionMode
  reviewMode?: ExecutionMode
  autoReview?: boolean
  maxFixRounds?: MaxFixRounds
  testCommand?: string
  focusedTestCommand?: string
}

export interface RelayCommandResult {
  ok: boolean
  message: string
  state: RelayPluginState
  updatedMarkdown?: string
}

declare module 'orca' {
  interface PluginRequests {
    'relay.openRouterUsage': {
      input: undefined
      output: { configured: boolean; usage: OpenRouterUsage | null; error?: string }
    }
    'relay.getState': {
      input: { selectRelativePath?: string; selectRelayId?: string } | undefined
      output: RelayPluginState
    }
    'relay.discoverModels': {
      input: RelayDiscoverModelsInput
      output: { harness: HarnessId; models: ModelOption[] }
    }
    'relay.createContract': {
      input: RelayCreateContractInput | undefined
      output: RelayCommandResult
    }
    'relay.newContractDraft': {
      input: undefined
      output: { markdown: string }
    }
    'relay.openContract': {
      input: { relativePath: string }
      output: { ok: boolean }
    }
    'relay.runTests': {
      input: RelayContractActionInput | undefined
      output: RelayCommandResult
    }
    'relay.approveVerification': {
      input: RelayApproveVerificationInput
      output: RelayCommandResult
    }
    'relay.runImplement': {
      input: RelayContractActionInput | undefined
      output: RelayCommandResult
    }
    'relay.runPlanning': {
      input: RelayRunPlanningInput
      output: RelayCommandResult
    }
    'relay.approvePlan': {
      input: RelayApprovePlanInput
      output: RelayCommandResult
    }
    'relay.runReview': {
      input: RelayContractActionInput | undefined
      output: RelayCommandResult
    }
    'relay.captureVerdict': {
      input: RelayCaptureVerdictInput | undefined
      output: RelayCommandResult
    }
    'relay.convertCounterexampleAndFix': {
      input: RelayContractActionInput | undefined
      output: RelayCommandResult
    }
    'relay.gateDecision': {
      input: RelayGateDecisionInput
      output: RelayCommandResult
    }
    'relay.updateContractConfig': {
      input: RelayUpdateContractConfigInput
      output: RelayCommandResult
    }
    'relay.cancelAction': {
      input: (Pick<RelayContractActionInput, 'workspaceId' | 'relayId' | 'relativePath'> & { terminalId?: string }) | undefined
      output: { ok: boolean; message: string }
    }
    'relay.focusSession': {
      input: Record<string, never> | undefined
      output: { ok: boolean; message: string }
    }
  }

  interface PluginPanelEvents {
    'relay.stateChanged': RelayPluginState
    'relay.contractUpdated': {
      relayId: string
      relativePath: string
      contract: RelayContract
      rawMarkdown: string
    }
  }
}
