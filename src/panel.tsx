import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Text,
  type PanelContext,
  type Tone
} from 'orca'
import { OpenRouterAccount, OpenRouterModelInput } from './openrouter-panel'
import { openReviewFindings } from './review-findings'
import { canReplanWithFindings } from './planning'
import { hasPassingFullSuite, suggestFocusedTestCommand } from './test-evidence'
import type { RelayCommandResult, RelayPluginState } from './protocol'
import { validateContractForImplement, type RelayPhase } from './relay-format'
import type { EffortLevel, ExecutionMode, HarnessId, MaxFixRounds } from './security'

const DEFAULT_MODEL_VALUE = '__default__'

const HARNESS_FALLBACK_OPTIONS: readonly { value: HarnessId; label: string }[] = [
  { value: 'antigravity', label: 'Antigravity (agy)' },
  { value: 'gemini', label: 'Gemini CLI' },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'cursor', label: 'Cursor CLI' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'custom', label: 'Custom CLI' }
]

const EFFORT_OPTIONS: readonly { value: EffortLevel; label: string }[] = [
  { value: 'default', label: 'Effort: Default' },
  { value: 'low', label: 'Effort: Low' },
  { value: 'medium', label: 'Effort: Medium' },
  { value: 'high', label: 'Effort: High' },
  { value: 'xhigh', label: 'Effort: XHigh' },
  { value: 'max', label: 'Effort: Max' }
]

const MODE_OPTIONS: readonly { value: ExecutionMode; label: string }[] = [
  { value: 'interactive', label: 'Interactive Tab' },
  { value: 'headless', label: 'Headless JSON' }
]

const FIX_ROUNDS_OPTIONS: readonly { value: string; label: string }[] = [
  { value: '0', label: 'Max Fix: 0 (Human Gate only)' },
  { value: '1', label: 'Max Fix: 1 round (Default)' },
  { value: '2', label: 'Max Fix: 2 rounds' }
]

const INITIAL_STATE: RelayPluginState = {
  workspaceId: null,
  workspaceName: null,
  workspacePath: null,
  branch: null,
  contracts: [],
  activeRelativePath: null,
  activeContract: null,
  harnesses: [],
  modelsByHarness: {},
  activeSession: null,
  lastTestRun: null,
  lastGitDiffSummary: '',
  busy: false,
  lastNotice: null,
  lastError: null
}

const stateAtom = atom<RelayPluginState>('panelState', INITIAL_STATE, { persist: 'plugin' })
const newTitleAtom = atom<string>('newTitle', '')
const actionBusyAtom = atom<boolean>('actionBusy', false)
const testCmdDraftAtom = atom<string>('testCmdDraft', '')
const focusedCmdDraftAtom = atom<string>('focusedCmdDraft', '')
const testCmdSyncedAtom = atom<boolean>('testCmdSynced', false)
const verificationApprovalOpen = atom<boolean>('verificationApprovalOpen', false)
const testOutputOpen = atom<boolean>('testOutputOpen', false)

function applyPanelState(next: RelayPluginState): void {
  set(stateAtom, next)
  set(testCmdDraftAtom, next.activeContract?.testCommand ?? '')
  set(focusedCmdDraftAtom, next.activeContract?.focusedTestCommand ?? '')
  set(testCmdSyncedAtom, true)
}

function harnessSelectOptions(state: RelayPluginState): { value: string; label: string }[] {
  if (state.harnesses.length === 0) {
    return [...HARNESS_FALLBACK_OPTIONS]
  }
  return state.harnesses.map((h) => ({
    value: h.id,
    label: h.id === 'custom' ? h.label : `${h.label}${h.installed ? '' : ' (not found)'}`
  }))
}

function modelSelectOptions(state: RelayPluginState, harness: HarnessId, currentModel: string): { value: string; label: string }[] {
  const discovered = state.modelsByHarness[harness] ?? []
  const opts: { value: string; label: string }[] = [
    { value: DEFAULT_MODEL_VALUE, label: 'Model: Harness default' }
  ]
  let found = currentModel === ''
  for (const m of discovered) {
    opts.push({ value: m.id, label: m.label })
    if (m.id === currentModel) found = true
  }
  if (!found && currentModel) {
    opts.push({ value: currentModel, label: currentModel })
  }
  return opts
}

async function refreshState(selectRelativePath?: string): Promise<void> {
  try {
    const next = await plugin.request('relay.getState', selectRelativePath ? { selectRelativePath } : undefined)
    applyPanelState(next)
  } catch (err) {
    set(stateAtom, {
      ...read(stateAtom),
      lastError: err instanceof Error ? err.message : String(err)
    })
  }
}

async function runAction(run: () => Promise<RelayCommandResult>): Promise<void> {
  if (read(actionBusyAtom)) return
  set(actionBusyAtom, true)
  try {
    const res = await run()
    applyPanelState({
      ...res.state,
      lastNotice: res.ok ? res.message : res.state.lastNotice,
      lastError: res.ok ? null : res.state.lastError ?? (res.state.lastNotice ? null : res.message)
    })
  } catch (err) {
    set(stateAtom, {
      ...read(stateAtom),
      lastError: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(actionBusyAtom, false)
  }
}

function phaseTone(phase: RelayPhase): Tone {
  switch (phase) {
    case 'plan':
      return 'neutral'
    case 'implement':
    case 'fix':
      return 'accent'
    case 'review':
      return 'warning'
    case 'gate':
      return 'accent'
    case 'accepted':
      return 'success'
  }
}

function phaseLabel(phase: RelayPhase, fixRound: number, maxFixRounds: number): string {
  switch (phase) {
    case 'plan':
      return 'Plan'
    case 'implement':
      return 'Implement'
    case 'review':
      return 'Review'
    case 'fix':
      return `Fix (${fixRound}/${maxFixRounds})`
    case 'gate':
      return 'Human Gate'
    case 'accepted':
      return 'Accepted'
  }
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(
    plugin.on('relay.stateChanged', (nextState) => {
      applyPanelState(nextState)
    })
  )
  void refreshState()
}

export default function AgentRelayPanel() {
  const state = read(stateAtom)
  const newTitle = read(newTitleAtom)
  const isBusy = read(actionBusyAtom) || state.busy
  const session = state.activeSession
  const agentRunning = session?.mode === 'interactive' && session.state !== 'done' && session.state !== 'canceled'
  const contract = state.activeContract
  const suggestedFocus = contract ? suggestFocusedTestCommand(contract) : null
  const replanWithFindings = contract ? canReplanWithFindings(contract) : false
  const planning = state.planningProgress
  const preImplementPlanning = contract?.phase === 'plan' && Boolean(contract.planning || planning)
  const needsApproval = Boolean(contract?.planning || planning) && planning?.status !== 'approved'

  const phaseOrder: RelayPhase[] = ['plan', 'implement', 'review', 'fix', 'gate']
  const currentPhaseIdx = contract ? phaseOrder.indexOf(contract.phase) : -1

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={2}>Dorca</Heading>
        <Row gap="xs">
          {state.branch ? <Badge tone="neutral">{state.branch}</Badge> : null}
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={isBusy}
            onPress={() => void refreshState()}
          >
            Sync
          </Button>
        </Row>
      </Row>

      {state.lastError ? (
        <Callout tone="danger" title="Action Blocked">
          <Text size="sm">{state.lastError}</Text>
        </Callout>
      ) : null}

      {state.lastNotice && !state.lastError ? (
        <Callout tone="accent" title="Status">
          <Text size="sm">{state.lastNotice}</Text>
        </Callout>
      ) : null}

      {state.backgroundTurnElsewhere ? (
        <Callout tone="accent" title="Background turn in progress">
          <Text size="sm">Open the contract that started the turn to see its progress or cancel it.</Text>
        </Callout>
      ) : null}

      <OpenRouterAccount busy={isBusy} />

      <Card
        title="Contracts (.relay.md)"
        description={state.workspaceName || 'No active workspace'}
      >
        <Stack gap="xs">
          {state.contracts.length > 0 ? (
            <Row gap="xs" align="end">
              <Select
                label="Active Contract"
                value={state.activeRelativePath ?? ''}
                options={state.contracts.map((c) => ({
                  value: c.relativePath,
                  label: `${c.title} (${c.relativePath})`
                }))}
                onChange={(val) => void refreshState(val)}
              />
              {state.activeRelativePath ? (
                <Button
                  size="sm"
                  icon="open-external"
                  onPress={() =>
                    void plugin.request('relay.openContract', {
                      relativePath: state.activeRelativePath!
                    })
                  }
                >
                  Open
                </Button>
              ) : null}
            </Row>
          ) : (
            <EmptyState
              icon="file-text"
              title="No .relay.md contract found"
              description="Create a clean relay contract to start Plan -> Implement -> Review -> Fix -> Gate."
            />
          )}

          <Row gap="xs" align="end">
            <Input
              label="New Contract Title"
              labelHidden
              placeholder="New contract title..."
              value={newTitle}
              onChange={(val) => set(newTitleAtom, val)}
              onSubmit={(val) => {
                void runAction(() =>
                  plugin.request('relay.createContract', { title: val || 'New Relay Task' })
                )
                set(newTitleAtom, '')
              }}
            />
            <Button
              size="sm"
              variant="outline"
              icon="add"
              disabled={!state.workspaceId || isBusy}
              onPress={() => {
                const title = read(newTitleAtom).trim() || 'New Relay Task'
                void runAction(() => plugin.request('relay.createContract', { title }))
                set(newTitleAtom, '')
              }}
            >
              New .relay.md
            </Button>
          </Row>
        </Stack>
      </Card>

      {contract ? (
        <>
          <Card
            title="Relay Pipeline"
            description={`${contract.title} — ${phaseLabel(contract.phase, contract.fixRound, contract.maxFixRounds)}`}
          >
            <Stack gap="sm">
              <Text weight="semibold" size="sm">
                {`${contract.title} (${phaseLabel(contract.phase, contract.fixRound, contract.maxFixRounds)})`}
              </Text>
              <Row gap="xs" wrap>
                {phaseOrder.map((p, idx) => {
                  const isActive = contract.phase === p
                  const isDone =
                    contract.phase === 'accepted' || (currentPhaseIdx > idx && currentPhaseIdx >= 0)
                  const tone: Tone = isActive ? phaseTone(p) : isDone ? 'success' : 'neutral'
                  return (
                    <Badge key={p} tone={tone}>
                      {phaseLabel(p, contract.fixRound, contract.maxFixRounds)}
                    </Badge>
                  )
                })}
                {contract.phase === 'accepted' ? <Badge tone="success">Accepted</Badge> : null}
              </Row>

              {preImplementPlanning ? (
                <Callout tone="accent" title="Sequential Planning">
                  <Text size="sm">
                    {planning?.status === 'running' && planning.currentAgent
                      ? `Running turn ${planning.contributions.length + 1} of ${planning.totalTurns} · ${planning.currentAgent.model || planning.currentAgent.harness}`
                      : planning?.status === 'ready' ? 'Read the proposed plan in the contract editor and approve it or request a refinement.'
                        : planning?.status === 'paused' ? 'Open the contract editor to see the paused turn and resume planning.'
                          : planning?.status === 'clarification' ? 'Open the contract editor to answer the draft questions and continue planning.'
                            : planning?.status === 'approved' ? 'Plan approved. Run Implement when you’re ready.'
                              : 'Open the contract editor to run and approve the plan.'}
                  </Text>
                  <Button size="xs" variant="outline" onPress={() => {
                    if (state.activeRelativePath) void plugin.request('relay.openContract', { relativePath: state.activeRelativePath })
                  }}>
                    Open Contract
                  </Button>
                </Callout>
              ) : null}

              {(!preImplementPlanning || !needsApproval) && (() => {
                const check = validateContractForImplement(contract)
                if (check.ok) return null
                return (
                  <Callout tone="warning" title="Plan Gate">
                    <Text size="sm">{check.errors.join(' ')}</Text>
                  </Callout>
                )
              })()}

              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  variant="solid"
                  tone="accent"
                  icon="play"
                  disabled={isBusy || agentRunning || session?.awaitingHandoff || needsApproval || !validateContractForImplement(contract).ok}
                  onPress={() =>
                    void runAction(() =>
                      plugin.request('relay.runImplement', {
                        background: contract.implementMode === 'headless' || contract.implementer.harness === 'openrouter',
                        workspaceId: state.workspaceId ?? undefined,
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined
                      }, { timeoutMs: 120_000 })
                    )
                  }
                >
                  Run Implement
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  icon="search"
                  disabled={isBusy || preImplementPlanning || agentRunning}
                  onPress={() =>
                    void runAction(() =>
                      plugin.request('relay.runReview', {
                        background: true,
                        workspaceId: state.workspaceId ?? undefined,
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined
                      }, { timeoutMs: 120_000 })
                    )
                  }
                >
                  Run Review
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  icon="wrench"
                  disabled={
                    isBusy ||
                    agentRunning ||
                    session?.awaitingHandoff ||
                    needsApproval ||
                    contract.review.verdict !== 'FAIL' ||
                    !contract.review.counterexample ||
                    contract.fixRound >= contract.maxFixRounds
                  }
                  onPress={() =>
                    void runAction(() =>
                      plugin.request('relay.convertCounterexampleAndFix', {
                        background: contract.implementMode === 'headless' || contract.implementer.harness === 'openrouter',
                        workspaceId: state.workspaceId ?? undefined,
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined
                      }, { timeoutMs: 120_000 })
                    )
                  }
                >
                  {`Convert & Fix (${contract.fixRound}/${contract.maxFixRounds})`}
                </Button>
                {isBusy && !state.backgroundTurnElsewhere ? (
                  <Button
                    size="sm"
                    variant="outline"
                    tone="danger"
                    icon="stop"
                    onPress={() => void plugin.request('relay.cancelAction', {
                      workspaceId: state.workspaceId ?? undefined,
                      relayId: contract.id,
                      relativePath: state.activeRelativePath ?? undefined
                    })}
                  >
                    Cancel
                  </Button>
                ) : null}
              </Row>

              <Separator />

              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  tone="success"
                  icon="check"
                  disabled={isBusy || preImplementPlanning || !hasPassingFullSuite(contract, state.lastTestRun, state.activeRelativePath)}
                  onPress={() =>
                    void runAction(() =>
                      plugin.request('relay.gateDecision', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        decision: 'accept'
                      })
                    )
                  }
                >
                  Accept
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  icon="edit"
                  disabled={isBusy || (replanWithFindings && state.activeSession?.state === 'working')}
                  onPress={() =>
                    void runAction(() =>
                      plugin.request('relay.gateDecision', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        decision: replanWithFindings ? 'replanWithFindings' : 'replan'
                      }, { timeoutMs: 120_000 })
                    )
                  }
                >
                  {replanWithFindings ? 'Replan with Findings' : 'Replan'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="terminal"
                  disabled={
                    isBusy ||
                    !(
                      state.resumableSession?.sessionId ||
                      state.resumableSession?.terminalId ||
                      state.activeSession?.sessionId ||
                      state.activeSession?.terminalId
                    )
                  }
                  onPress={() =>
                    void runAction(() =>
                      plugin.request('relay.gateDecision', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        decision: 'resumeSession'
                      })
                    )
                  }
                >
                  Resume Session
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title="Agents & Modes" description="Configure Implementer, Reviewer & Fix budget">
            <Stack gap="sm">
              <Stack gap="xs">
                <Text size="xs" weight="semibold">
                  Implementer
                </Text>
                <Select
                  label="Implementer Harness"
                  labelHidden
                  value={contract.implementer.harness}
                  options={harnessSelectOptions(state)}
                  disabled={isBusy}
                  onChange={(value) =>
                    void runAction(() =>
                      plugin.request('relay.updateContractConfig', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        implementer: { harness: value as HarnessId, model: '' }
                      })
                    )
                  }
                />
                {contract.implementer.harness === 'openrouter' ? (
                  <OpenRouterModelInput role="implementer" model={contract.implementer.model}
                    contractPath={(state.workspaceId ?? '') + '/' + state.activeRelativePath} disabled={isBusy}
                    save={(model) => void runAction(() => plugin.request('relay.updateContractConfig', {
                      relayId: contract.id, relativePath: state.activeRelativePath ?? undefined, implementer: { model }
                    }))} />
                ) : (
                  <Select
                    label="Implementer Model"
                    labelHidden
                    value={contract.implementer.model || DEFAULT_MODEL_VALUE}
                    options={modelSelectOptions(state, contract.implementer.harness, contract.implementer.model)}
                    disabled={isBusy}
                    onChange={(value) =>
                      void runAction(() =>
                        plugin.request('relay.updateContractConfig', {
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined,
                          implementer: { model: value === DEFAULT_MODEL_VALUE ? '' : value }
                        })
                      )
                    }
                  />
                )}
                <Row gap="xs">
                  <Select
                    label="Implementer Effort"
                    labelHidden
                    value={contract.implementer.harness === 'openrouter' ? 'default' : contract.implementer.effort}
                    options={[...EFFORT_OPTIONS]}
                    disabled={isBusy || contract.implementer.harness === 'openrouter'}
                    onChange={(value) =>
                      void runAction(() =>
                        plugin.request('relay.updateContractConfig', {
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined,
                          implementer: { effort: value as EffortLevel }
                        })
                      )
                    }
                  />
                  <Select
                    label="Implement Mode"
                    labelHidden
                    value={contract.implementMode}
                    options={[...MODE_OPTIONS]}
                    disabled={isBusy || contract.implementer.harness === 'openrouter'}
                    onChange={(value) =>
                      void runAction(() =>
                        plugin.request('relay.updateContractConfig', {
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined,
                          implementMode: value as ExecutionMode
                        })
                      )
                    }
                  />
                </Row>
              </Stack>

              <Separator />

              <Stack gap="xs">
                <Text size="xs" weight="semibold">
                  Reviewer (Read-Only)
                </Text>
                <Select
                  label="Reviewer Harness"
                  labelHidden
                  value={contract.reviewer.harness}
                  options={harnessSelectOptions(state)}
                  disabled={isBusy}
                  onChange={(value) =>
                    void runAction(() =>
                      plugin.request('relay.updateContractConfig', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        reviewer: { harness: value as HarnessId, model: '' }
                      })
                    )
                  }
                />
                {contract.reviewer.harness === 'openrouter' ? (
                  <OpenRouterModelInput role="reviewer" model={contract.reviewer.model}
                    contractPath={(state.workspaceId ?? '') + '/' + state.activeRelativePath} disabled={isBusy}
                    save={(model) => void runAction(() => plugin.request('relay.updateContractConfig', {
                      relayId: contract.id, relativePath: state.activeRelativePath ?? undefined, reviewer: { model }
                    }))} />
                ) : (
                  <Select
                    label="Reviewer Model"
                    labelHidden
                    value={contract.reviewer.model || DEFAULT_MODEL_VALUE}
                    options={modelSelectOptions(state, contract.reviewer.harness, contract.reviewer.model)}
                    disabled={isBusy}
                    onChange={(value) =>
                      void runAction(() =>
                        plugin.request('relay.updateContractConfig', {
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined,
                          reviewer: { model: value === DEFAULT_MODEL_VALUE ? '' : value }
                        })
                      )
                    }
                  />
                )}
                <Row gap="xs">
                  <Select
                    label="Reviewer Effort"
                    labelHidden
                    value={contract.reviewer.harness === 'openrouter' ? 'default' : contract.reviewer.effort}
                    options={[...EFFORT_OPTIONS]}
                    disabled={isBusy || contract.reviewer.harness === 'openrouter'}
                    onChange={(value) =>
                      void runAction(() =>
                        plugin.request('relay.updateContractConfig', {
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined,
                          reviewer: { effort: value as EffortLevel }
                        })
                      )
                    }
                  />
                  <Select
                    label="Review Mode"
                    labelHidden
                    value={contract.reviewMode}
                    options={[...MODE_OPTIONS]}
                    disabled={isBusy || contract.reviewer.harness === 'openrouter'}
                    onChange={(value) =>
                      void runAction(() =>
                        plugin.request('relay.updateContractConfig', {
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined,
                          reviewMode: value as ExecutionMode
                        })
                      )
                    }
                  />
                </Row>
              </Stack>

              <Separator />

              <Select
                label="Max Fix Rounds"
                labelHidden
                value={String(contract.maxFixRounds)}
                options={[...FIX_ROUNDS_OPTIONS]}
                disabled={isBusy}
                onChange={(value) =>
                  void runAction(() =>
                    plugin.request('relay.updateContractConfig', {
                      relayId: contract.id,
                      relativePath: state.activeRelativePath ?? undefined,
                      maxFixRounds: Number(value) as MaxFixRounds
                    })
                  )
                }
              />

              <Switch
                label="Auto-Review after Implement or Fix"
                checked={Boolean(contract.autoReview)}
                disabled={isBusy}
                onChange={(checked) =>
                  void runAction(() =>
                    plugin.request('relay.updateContractConfig', {
                      relayId: contract.id,
                      relativePath: state.activeRelativePath ?? undefined,
                      autoReview: checked
                    })
                  )
                }
              />

              <Text size="xs" muted>
                {`Installed CLIs: ${
                  state.harnesses
                    .filter((h) => h.installed && h.id !== 'custom' && h.id !== 'openrouter')
                    .map((h) => h.id)
                    .join(', ') || 'none detected'
                }`}
              </Text>
            </Stack>
          </Card>

          <Card title="Verification & Review" description={`Full suite · ${contract.testCommand}`}>
            <Stack gap="xs">
              {state.workspaceId && state.workspacePath && state.activeRelativePath ? (
                <Collapsible title="Workspace verification approval" open={read(verificationApprovalOpen)}
                  onChange={(open) => set(verificationApprovalOpen, open)}>
                  <Stack gap="xs">
                    <Text size="sm">
                      {state.verificationApproval?.command
                        ? `Approved command: ${state.verificationApproval.command} · ${state.verificationApproval.mode === 'local' ? 'Local' : 'Docker'}`
                        : 'Approve the saved contract command for this workspace.'}
                    </Text>
                    {contract.focusedTestCommand ? <Text size="sm">{`Focus on fixes: ${contract.focusedTestCommand}`}</Text> : null}
                    <Text size="xs">{state.workspacePath}</Text>
                    <Text size="sm">Local tests run repository code with the permissions of your Orca user.</Text>
                    <Row gap="xs" wrap>
                      {(['docker', 'local'] as const).map((mode) => (
                        <Button
                          key={mode}
                          size="xs"
                          variant="outline"
                          disabled={isBusy || !contract.testCommand.trim()}
                          onPress={() => void runAction(() => plugin.request('relay.approveVerification', {
                            workspaceId: state.workspaceId!,
                            workspacePath: state.workspacePath!,
                            relativePath: state.activeRelativePath!,
                            relayId: contract.id,
                            command: contract.testCommand,
                            ...(contract.focusedTestCommand ? { focusedCommand: contract.focusedTestCommand } : {}),
                            mode
                          }))}
                        >
                          {mode === 'local' ? 'Trust Workspace & Approve Local' : 'Approve in Docker'}
                        </Button>
                      ))}
                    </Row>
                  </Stack>
                </Collapsible>
              ) : null}
              <Row gap="xs" align="center">
                <Input
                  label="Test Command"
                  labelHidden
                  value={read(testCmdSyncedAtom) ? read(testCmdDraftAtom) : contract.testCommand}
                  placeholder="npm test / pytest / php artisan test"
                  disabled={isBusy}
                  onChange={(value) => set(testCmdDraftAtom, value)}
                  onSubmit={(value) =>
                    void runAction(() =>
                      plugin.request('relay.updateContractConfig', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        testCommand: value
                      })
                    )
                  }
                />
                <Button
                  size="xs"
                  variant="outline"
                  disabled={isBusy}
                  onPress={() => {
                    const nextCmd = (
                      read(testCmdSyncedAtom) ? read(testCmdDraftAtom) : contract.testCommand
                    ).trim()
                    void runAction(() =>
                      plugin.request('relay.updateContractConfig', {
                        relayId: contract.id,
                        relativePath: state.activeRelativePath ?? undefined,
                        testCommand: nextCmd
                      })
                    )
                  }}
                >
                  Save Cmd
                </Button>
              </Row>
              <Row gap="xs" align="center">
                <Input label="Focused tests for fixes (optional)"
                  value={read(testCmdSyncedAtom) ? read(focusedCmdDraftAtom) : contract.focusedTestCommand ?? ''}
                  placeholder="e.g. pytest tests/test_usage.py" disabled={isBusy}
                  onChange={value => set(focusedCmdDraftAtom, value)}
                  onSubmit={value => void runAction(() => plugin.request('relay.updateContractConfig', {
                    relayId: contract.id, relativePath: state.activeRelativePath ?? undefined, focusedTestCommand: value
                  }))} />
                {suggestedFocus ? <Button size="xs" variant="outline" disabled={isBusy}
                  onPress={() => void runAction(() => plugin.request('relay.updateContractConfig', {
                    relayId: contract.id, relativePath: state.activeRelativePath ?? undefined, focusedTestCommand: suggestedFocus
                  }))}>{`Use ${suggestedFocus}`}</Button> : null}
                <Button size="xs" variant="outline" disabled={isBusy}
                  onPress={() => void runAction(() => plugin.request('relay.updateContractConfig', {
                    relayId: contract.id, relativePath: state.activeRelativePath ?? undefined,
                    focusedTestCommand: read(focusedCmdDraftAtom)
                  }))}>Save focused tests</Button>
              </Row>
              <Row justify="between" align="center">
                <Row gap="xs">
                  <Badge
                    tone={
                      contract.review.verdict === 'PASS'
                        ? 'success'
                        : contract.review.verdict === 'FAIL'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {`Verdict: ${contract.review.verdict}`}
                  </Badge>
                  {state.lastTestRun ? (
                    <Badge tone={state.lastTestRun.passed ? 'success' : 'danger'}>
                      {`${state.lastTestRun.kind === 'focused' ? 'Focused' : 'Full'} tests ${state.lastTestRun.passed ? 'PASS' : 'FAIL'}`}
                    </Badge>
                  ) : null}
                </Row>
                <Row gap="xs">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={isBusy}
                    onPress={() =>
                      void runAction(() =>
                        plugin.request('relay.runTests', {
                          background: true,
                          workspaceId: state.workspaceId ?? undefined,
                          relayId: contract.id,
                          relativePath: state.activeRelativePath ?? undefined
                        })
                      )
                    }
                  >
                    Run full suite
                  </Button>
                  {state.activeSession?.role === 'review' &&
                  state.activeSession.mode === 'interactive' ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={isBusy}
                      onPress={() =>
                        void runAction(() =>
                          plugin.request('relay.captureVerdict', {
                            relayId: contract.id,
                            relativePath: state.activeRelativePath ?? undefined
                          })
                        )
                      }
                    >
                      Capture Verdict
                    </Button>
                  ) : null}
                </Row>
              </Row>

              {state.lastTestRun?.outputExcerpt ? (
                <Collapsible title="Test output" open={read(testOutputOpen)} onChange={(open) => set(testOutputOpen, open)}>
                  <Code block>{state.lastTestRun.outputExcerpt}</Code>
                </Collapsible>
              ) : null}
              {contract.review.summary ? <Text size="sm">{contract.review.summary}</Text> : null}

              {openReviewFindings(contract.review).map(finding => (
                <Callout tone="warning" title={contract.review.findings ? finding.id + ' · ' + finding.summary : 'Counterexample'}>
                  <Stack gap="xs">
                    <Text size="xs"><Code>{finding.fileHint || 'n/a'}</Code></Text>
                    <Text size="xs">{`Evidence: ${finding.evidence}`}</Text>
                    <Text size="xs">{`Input: ${finding.input}`}</Text>
                    <Text size="xs">{`Expected: ${finding.expected}`}</Text>
                    <Text size="xs">{`Actual: ${finding.actual}`}</Text>
                  </Stack>
                </Callout>
              ))}

              {(contract.review.resolvedFindings ?? []).map(item => (
                <Text size="sm">{`Verified fix · ${item.id}: ${item.evidence}`}</Text>
              ))}
              {state.scopeDrift && state.scopeDrift.length > 0 ? (
                <Callout tone="warning" title="Scope Drift">
                  <Text size="xs">{`Changed outside Scope: ${state.scopeDrift.join(', ')}`}</Text>
                </Callout>
              ) : null}

              {state.suggestedCommitMessage && contract.phase === 'accepted' ? (
                <Callout tone="success" title="Commit Handoff">
                  <Code block>{state.suggestedCommitMessage}</Code>
                </Callout>
              ) : null}
            </Stack>
          </Card>

          {state.activeSession ? (
            <Card
              title="Active Session"
              description={`${state.activeSession.role.toUpperCase()} — ${state.activeSession.harness} (${state.activeSession.state})`}
            >
              <Row justify="between" align="center">
                <Text size="xs" muted>
                  {state.activeSession.model || 'default model'}
                </Text>
                {state.activeSession.terminalId ? (
                  <Button
                    size="xs"
                    icon="terminal"
                    onPress={() => void plugin.request('relay.focusSession', {})}
                  >
                    Focus Terminal
                  </Button>
                ) : null}
              </Row>
            </Card>
          ) : null}
        </>
      ) : null}
    </Stack>
  )
}
