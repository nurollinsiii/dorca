import { hasPassingFullSuite, suggestFocusedTestCommand } from '../test-evidence'
import type { EditorSession } from 'orca/frame'
import { openReviewFindings } from '../review-findings'
import { editorActionDocument } from './action-document'
import type { HarnessInfo, ModelOption } from '../harnesses'
import type { ContractOperation, RelayCommandResult, RelayPluginState } from '../protocol'
import {
  DEFAULT_PLANNING,
  PLANNING_HARNESSES,
  PLANNING_DEFAULTS_KEY,
  PLANNING_SLOTS,
  applyPlanningPreset,
  getPlanningSteps,
  canReplanWithFindings,
  readReplanFindings,
  planningBrief,
  planningConfigFields,
  questionText,
  type PlanningAgent,
  type PlanningAgentConfig,
  type PlanningProgress,
  type PlanningQuestion,
  type PlanningSlot,
  type ProposedField
} from '../planning'
import {
  applyPlanningProposal,
  buildSuggestedCommitMessage,
  DEFAULT_GOAL_PLACEHOLDER,
  initializeRelayFromMarkdown,
  isRelayContractMarkdown,
  isNewRelayTemplate,
  mergeRelayDocuments,
  parseRelayMarkdown,
  serializeRelayMarkdown,
  validateContractForImplement,
  type HarnessRoleConfig,
  type RelayContract
} from '../relay-format'
import {
  extractModelEffortSuffix,
  parseTestCommandSpec,
  reconcileModelAndEffort,
  type EffortLevel,
  type ExecutionMode,
  type HarnessId,
  type MaxFixRounds
} from '../security'
import {
  findEditorContractTarget, getWorkflowView, matchesEditorContractTarget, WORKFLOW_STEPS,
  type EditorContractTarget, type WorkflowAction, type WorkflowView
} from './workflow'

const ACTION_OPERATIONS: Record<string, ContractOperation['kind'] | undefined> = {
  'relay.runPlanning': 'plan',
  'relay.runImplement': 'implement',
  'relay.runReview': 'review',
  'relay.convertCounterexampleAndFix': 'fix',
  'relay.runTests': 'verify'
}

interface EditorViewState {
  rawText: string
  isRelay: boolean
  contract: RelayContract | null
  pluginState: RelayPluginState | null
  statusMessage: string | null
  errorMessage: string | null
  runningAction: boolean
  startingOperation: ContractOperation['kind'] | undefined
  pasteVerdictOpen: boolean
  pasteVerdictText: string
}

const state: EditorViewState = {
  rawText: '',
  isRelay: false,
  contract: null,
  pluginState: null,
  statusMessage: null,
  errorMessage: null,
  runningAction: false,
  startingOperation: undefined,
  pasteVerdictOpen: false,
  pasteVerdictText: ''
}

let editorTarget: EditorContractTarget | null = null
let backgroundAction: EditorContractTarget | null = null
let planningFeedback = ''
interface QuestionDraft {
  key: string
  index: number
  answers: { choice: number | 'custom' | null; custom: string }[]
  error?: string
}
let questionDraft: QuestionDraft | null = null
let docSession: EditorSession<string> | null = null

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | undefined> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue
    if (v === true) {
      node.setAttribute(k, '')
    } else {
      node.setAttribute(k, v)
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function applyRawDocument(raw: string): void {
  state.rawText = raw
  if (!isRelayContractMarkdown(raw)) {
    state.isRelay = false
    state.contract = null
    return
  }
  const parsed = parseRelayMarkdown(raw)
  state.isRelay = parsed.isRelayContract
  state.contract = parsed.contract
}

function commitContractEdit(updater: (current: RelayContract) => RelayContract, rerender = true): void {
  if (!state.contract || !docSession || docSession.readOnly) return
  const next = updater({
    ...state.contract,
    updatedAt: new Date().toISOString()
  })
  state.contract = next
  const serialized = serializeRelayMarkdown(next)
  state.rawText = serialized
  docSession.change(serialized)
  if (rerender) render()
}

async function callWorker<T>(name: string, input?: unknown): Promise<T> {
  const res = await window.orca.host.call('plugin.request', {
    name,
    input: input as never,
    timeoutMs: 120_000
  })
  return res.output as T
}

async function refreshPluginState(): Promise<void> {
  try {
    const input = editorTarget ? { selectRelativePath: editorTarget.relativePath }
      : state.contract ? { selectRelayId: state.contract.id } : undefined
    state.pluginState = await callWorker<RelayPluginState>('relay.getState', input)
    if (!editorTarget && state.contract) {
      editorTarget = findEditorContractTarget(state.contract, state.pluginState)
    }
  } catch {
    // Worker may still be starting or unavailable in offline tests
  }
  render()
}

async function runWorkerAction(
  method:
    | 'relay.createContract'
    | 'relay.runTests'
    | 'relay.approveVerification'
    | 'relay.runImplement'
    | 'relay.runPlanning'
    | 'relay.approvePlan'
    | 'relay.runReview'
    | 'relay.captureVerdict'
    | 'relay.convertCounterexampleAndFix'
    | 'relay.gateDecision',
  extraPayload: Record<string, unknown> = {}
): Promise<void> {
  if (!state.contract || state.runningAction) return
  const submittedQuestions = extraPayload.answers ? questionDraft : null
  if (submittedQuestions) delete submittedQuestions.error
  state.runningAction = true
  state.startingOperation = ACTION_OPERATIONS[method]
    ?? (extraPayload.decision === 'replanWithFindings' ? 'replan' : undefined)
  state.errorMessage = null
  state.statusMessage = null
  render()

  try {
    if (method !== 'relay.createContract') {
      if (docSession && !docSession.readOnly) await docSession.flush()
      if (!editorTarget) await refreshPluginState()
      if (!editorTarget || editorTarget.relayId !== state.contract?.id ||
          editorTarget.workspaceId !== state.pluginState?.workspaceId) {
        throw new Error('Save the contract and focus its Orca workspace, then check the saved file.')
      }
    }
    const contract = state.contract
    if (!contract) return
    const background = method === 'relay.runPlanning' || method === 'relay.runReview' || method === 'relay.runTests' ||
      ((method === 'relay.runImplement' || method === 'relay.convertCounterexampleAndFix') &&
        (contract.implementMode === 'headless' || contract.implementer.harness === 'openrouter'))
    const args = { ...editorTarget, background, ...extraPayload }
    const saved = editorTarget && matchesEditorContractTarget(editorTarget, state.pluginState)
      ? state.pluginState?.activeContract ?? null : null
    const res = await callWorker<RelayCommandResult>(method, method === 'relay.createContract' ? {} : {
      ...args, ...await editorActionDocument(state.rawText, saved, args)
    })

    state.pluginState = res.state
    backgroundAction = res.ok && background && res.state.busy ? editorTarget : null
    if (res.ok) {
      state.statusMessage = res.message
      if (method === 'relay.runPlanning') {
        planningFeedback = ''
        questionDraft = null
      }
    } else {
      state.errorMessage = res.message
    }
  } catch (err) {
    state.errorMessage = err instanceof Error ? err.message : String(err)
  } finally {
    if (submittedQuestions && state.errorMessage) submittedQuestions.error = state.errorMessage
    state.runningAction = false
    state.startingOperation = undefined
    render()
  }
}

const PLANNING_LABELS = { claude: 'Claude Code', antigravity: 'Antigravity', codex: 'Codex' } as const
const SLOT_LABELS = { drafter: 'Draft and revise', critic: 'Corroborate and critique', synthesizer: 'Challenge and synthesize' } as const
const PLANNING_EFFORTS: { value: EffortLevel; label: string }[] = [
  { value: 'default', label: 'Default effort' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'Extra high' },
  { value: 'max', label: 'Max' }
]

function planningAgentLabel(agent: PlanningAgent): string {
  const effort = PLANNING_EFFORTS.find((item) => item.value === agent.effort)?.label ?? agent.effort
  return `${PLANNING_LABELS[agent.harness]} · ${agent.model || 'Harness default'} · ${effort}`
}

function modelChoices(harness: HarnessId, models: readonly ModelOption[]) {
  const groups = new Map<string, ModelOption & { modelIds: Partial<Record<EffortLevel, string>> }>()
  for (const model of models) {
    const effort = harness === 'antigravity' ? extractModelEffortSuffix(model.id) : null
    const id = effort ? model.id.slice(0, -(effort.length + 1)) : model.id
    let choice = groups.get(id)
    if (!choice) {
      const label = effort
        ? (model.label === model.id ? id : model.label.replace(/\s+\((?:low|medium|high|xhigh|extra[- ]high|max)\)$/i, ''))
        : model.label
      choice = { id, label, modelIds: {} }
      groups.set(id, choice)
    }
    choice.modelIds[effort ?? 'default'] = model.id
  }
  return groups
}

function buildPlanningAgentForm(slot: PlanningSlot, agent: PlanningAgentConfig, disabled: boolean): HTMLElement {
  const label = SLOT_LABELS[slot]
  function edit(next: PlanningAgentConfig, rerender = true) {
    commitContractEdit((contract) => ({
      ...contract,
      planning: { ...contract.planning!, [slot]: next }
    }), rerender)
  }

  let title: HTMLElement = el('strong', {}, label)
  if (slot !== 'drafter') {
    const enabled = el('input', { type: 'checkbox', checked: !agent.disabled, disabled, 'aria-label': `Include ${label.toLowerCase()} agent` })
    enabled.onchange = () => {
      const next = { ...agent }
      if (enabled.checked) delete next.disabled
      else next.disabled = true
      edit(next)
    }
    title = el('label', { class: 'relay-planning-agent-title' }, enabled, title)
  }
  const fieldsDisabled = disabled || Boolean(agent.disabled)
  const harness = el('select', { class: 'relay-select', 'aria-label': `${label} harness`, disabled: fieldsDisabled },
    ...PLANNING_HARNESSES.map((value) => el('option', { value }, PLANNING_LABELS[value])))
  harness.value = agent.harness
  harness.onchange = () => edit({ ...agent, harness: harness.value as PlanningAgent['harness'], model: '' })

  const { modelControl, effort } = buildModelFields(slot, label, agent, fieldsDisabled, (config) =>
    edit({ ...agent, ...config }, false))
  return el('div', { class: 'relay-field' }, title, harness, modelControl, effort)
}

function buildModelFields(
  id: string,
  label: string,
  agent: HarnessRoleConfig,
  disabled: boolean,
  update: (config: Pick<HarnessRoleConfig, 'model' | 'effort'>) => void
) {
  const apiMode = agent.harness === 'openrouter'
  const placeholder = apiMode ? 'Choose or enter an OpenRouter model' : 'Harness default'
  const models = state.pluginState?.modelsByHarness[agent.harness] ?? []
  let catalog = modelChoices(agent.harness, models)
  function catalogChoice(modelId: string) {
    const suffix = agent.harness === 'antigravity' ? extractModelEffortSuffix(modelId) : null
    const choice = catalog.get(suffix ? modelId.slice(0, -(suffix.length + 1)) : modelId)
    return suffix || choice?.modelIds.default === modelId ? choice : undefined
  }

  const model = el('input', {
    class: 'relay-input', 'aria-label': `${label} model`, disabled,
    type: 'text', placeholder
  })
  const effort = el('select', { class: 'relay-select', 'aria-label': `${label} effort`, disabled })
  let selectedModel = agent.model
  let selectedEffort = agent.harness === 'antigravity' ? extractModelEffortSuffix(agent.model) ?? agent.effort : agent.effort

  function showSelection() {
    const choice = catalogChoice(selectedModel)
    const suffix = agent.harness === 'antigravity' ? extractModelEffortSuffix(selectedModel) : null
    model.value = choice?.id ?? selectedModel
    const options = suffix && !choice?.modelIds.default
      ? PLANNING_EFFORTS.filter(({ value }) => value === selectedEffort || Boolean(choice?.modelIds[value]))
      : PLANNING_EFFORTS
    effort.replaceChildren(...options.map(({ value, label }) => el('option', { value }, label)))
    effort.value = apiMode ? 'default' : selectedEffort
    effort.disabled = disabled || apiMode || options.length === 1
  }

  function chooseModel(value: string, requestedEffort = selectedEffort) {
    const choice = catalog.get(value.trim())
    const nextModel = choice
      ? choice.modelIds[requestedEffort] ?? choice.modelIds.default ?? choice.modelIds.high ?? Object.values(choice.modelIds)[0]!
      : value
    const reconciled = reconcileModelAndEffort({
      harness: agent.harness, currentModel: selectedModel, currentEffort: requestedEffort, nextModel
    })
    selectedModel = reconciled.model
    selectedEffort = reconciled.effort
    showSelection()
    // Keep the action under the pointer while the model input loses focus.
    update(reconciled)
  }
  showSelection()
  model.onchange = () => chooseModel(model.value)
  effort.onchange = () => chooseModel(catalogChoice(selectedModel)?.id ?? selectedModel, effort.value as EffortLevel)

  const menuId = `relay-models-${id}`
  const toggle = el('button', {
    class: 'relay-btn relay-model-toggle', type: 'button', disabled,
    'aria-label': `${label} model choices`, 'aria-expanded': 'false', 'aria-controls': menuId
  }, '▾')
  const menu = el('div', {
    class: 'relay-model-menu', id: menuId, hidden: true, role: 'group',
    'aria-label': `${label} available models`
  })
  const modelControl = el('div', { class: 'relay-model-control' }, model, toggle, menu)
  function setMenuOpen(open: boolean) {
    menu.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
  }
  function populateChoices() {
    menu.replaceChildren()
    return [{ id: '', label: apiMode ? 'Clear model' : 'Harness default' }, ...catalog.values()].map((option) => {
      const choice = el('button', { class: 'relay-model-option', type: 'button' },
        option.label, option.id && option.id !== option.label ? el('small', {}, option.id) : null)
      choice.onclick = () => {
        chooseModel(option.id)
        setMenuOpen(false)
        toggle.focus()
      }
      menu.append(choice)
      return { option, choice }
    })
  }
  let choices = populateChoices()
  let requestedCatalog = false
  const catalogStatus = el('div', { class: 'relay-model-status relay-meta', role: 'status' })
  async function loadCatalog() {
    requestedCatalog = true
    catalogStatus.textContent = 'Loading models…'
    menu.append(catalogStatus)
    try {
      const result = await callWorker<{ models: ModelOption[] }>('relay.discoverModels', { harness: agent.harness })
      catalog = modelChoices(agent.harness, result.models)
      choices = populateChoices()
      if (result.models.length) {
        if (document.activeElement === model) filterChoices()
        return
      }
      catalogStatus.textContent = 'No models listed. You can type a model ID.'
    } catch {
      catalogStatus.textContent = 'Model catalog unavailable. You can type a model ID.'
    }
    requestedCatalog = false
    menu.append(catalogStatus)
  }
  function filterChoices() {
    const query = model.value.trim().toLowerCase()
    for (const { option, choice } of choices) {
      choice.hidden = !option.id.toLowerCase().includes(query) && !option.label.toLowerCase().includes(query)
    }
    setMenuOpen(choices.some(({ choice }) => !choice.hidden))
  }
  model.oninput = filterChoices
  toggle.onclick = () => {
    const open = menu.hidden
    if (open) {
      for (const { choice } of choices) choice.hidden = false
      if (!requestedCatalog && (apiMode || agent.harness === 'codex' || !catalog.size && agent.harness === 'claude')) {
        void loadCatalog()
      }
    }
    setMenuOpen(open)
  }
  modelControl.onfocusout = (event) => {
    if (!(event.relatedTarget instanceof Node) || !modelControl.contains(event.relatedTarget)) setMenuOpen(false)
  }
  modelControl.onkeydown = (event) => {
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      toggle.focus()
    }
  }
  return { modelControl, effort }
}

async function savePlanningDefaults(): Promise<void> {
  if (!state.contract?.planning || !window.orca?.storage) return
  try {
    await window.orca.storage.set(PLANNING_DEFAULTS_KEY, planningConfigFields(state.contract.planning))
    state.errorMessage = null
    state.statusMessage = 'Saved these planning options for new contracts.'
  } catch (err) {
    state.errorMessage = err instanceof Error ? err.message : String(err)
  }
  render()
}

function planningFeedbackControls(label: string, placeholder: string, disabled: boolean): HTMLElement[] {
  const feedback = el('textarea', { id: 'relay-planning-feedback', class: 'relay-textarea', 'aria-label': 'Planning feedback', placeholder, disabled })
  feedback.value = planningFeedback
  const submit = el('button', { class: 'relay-btn', disabled: disabled || !planningFeedback.trim() }, label)
  feedback.oninput = () => {
    planningFeedback = feedback.value
    submit.disabled = disabled || !planningFeedback.trim()
  }
  submit.onclick = () => void runWorkerAction('relay.runPlanning', { feedback: planningFeedback.trim() })
  return [feedback, el('div', { class: 'relay-actions' }, submit)]
}

function planningQuestions(
  contract: RelayContract, progress: PlanningProgress, questions: PlanningQuestion[], disabled: boolean
): HTMLElement {
  const key = JSON.stringify([editorTarget, contract.id, progress.brief, progress.status, progress.proposalToken, questions])
  if (questionDraft?.key !== key) {
    questionDraft = {
      key, index: 0,
      answers: questions.map((question) => ({ choice: typeof question === 'string' ? 'custom' : null, custom: '' }))
    }
  }
  const draft = questionDraft
  const answerAt = (index: number): string => {
    const { choice, custom } = draft.answers[index]!
    const question = questions[index]!
    if (choice === 'custom') return custom.trim()
    if (choice === null || typeof question === 'string') return ''
    const option = question.options[choice]!
    return `${option.label} — ${option.explanation}`
  }
  const container = el('div', { class: 'relay-questions' })

  function showQuestion(focus = false) {
    const index = draft.index
    const question = questions[index]!
    const answer = draft.answers[index]!
    const title = el('legend', { id: 'relay-planning-questions', tabindex: '-1' },
      el('span', { class: 'relay-question-count' }, `Question ${index + 1} of ${questions.length}`),
      el('strong', {}, questionText(question)))
    const choices = el('fieldset', { class: 'relay-question-choices', disabled }, title)
    const custom = el('textarea', { class: 'relay-textarea', 'aria-label': 'Your answer', placeholder: 'Write your answer…' })
    custom.value = answer.custom
    custom.hidden = answer.choice !== 'custom'
    const last = index === questions.length - 1
    const next = el('button', { type: 'button', class: 'relay-btn primary', disabled: disabled || !answerAt(index) },
      last ? (progress.status === 'ready' ? 'Refine Plan' : 'Continue Planning') : 'Next')
    const back = workflowButton('Back', () => { draft.index--; showQuestion(true) }, '', disabled || index === 0)
    const update = () => { next.disabled = disabled || !answerAt(index) }
    if (typeof question !== 'string') {
      const addChoice = (value: number | 'custom', label: string, explanation?: string) => {
        const radio = el('input', { type: 'radio', name: 'planning-answer', checked: answer.choice === value })
        radio.onchange = () => {
          answer.choice = value
          custom.hidden = value !== 'custom'
          update()
        }
        choices.append(el('label', { class: 'relay-answer-choice' }, radio,
          el('span', {}, el('strong', {}, label),
            value === 0 ? el('span', { class: 'relay-recommended' }, 'Recommended') : null,
            explanation ? el('span', { class: 'relay-answer-explanation' }, explanation) : null)))
      }
      question.options.forEach((option, position) => addChoice(position, option.label, option.explanation))
      addChoice('custom', 'Write my own answer')
    } else if (question.length === 400) {
      choices.append(el('div', { class: 'relay-meta' }, 'An earlier Dorca version may have shortened this saved question.'))
    }
    custom.oninput = () => { answer.custom = custom.value; update() }
    next.onclick = () => {
      if (!last) { draft.index++; showQuestion(true); return }
      const answers = questions.map((q, i) => ({ question: questionText(q), answer: answerAt(i) }))
      void runWorkerAction('relay.runPlanning', {
        answers,
        ...(progress.proposalToken ? { proposalToken: progress.proposalToken } : {})
      })
    }
    choices.append(custom)
    container.replaceChildren(choices, el('div', { class: 'relay-actions' }, back, next))
    if (draft.error) container.append(el('div', { class: 'relay-banner error', role: 'alert' }, draft.error))
    if (focus) revealWorkflowField('relay-planning-questions')
  }
  showQuestion()
  return container
}

function buildPlanningCard(
  contract: RelayContract,
  progress: PlanningProgress | undefined,
  disabled: boolean,
  canDisable: boolean
): HTMLElement {
  const card = el('section', { id: 'relay-planning', tabindex: '-1', class: 'relay-card', 'aria-label': 'Sequential Planning' },
    el('strong', {}, 'Sequential Planning'))
  if (!contract.planning) {
    const enable = el('button', { class: 'relay-btn', disabled }, 'Set up Sequential Planning')
    enable.onclick = () => commitContractEdit((current) => ({ ...current, planning: DEFAULT_PLANNING }))
    card.append(
      el('div', {}, 'Start with one read-only planning turn, or choose additional planning agents.'),
      el('div', { class: 'relay-actions' }, enable))
    return card
  }

  const status = progress?.status
  const complete = status === 'ready' || status === 'approved'
  const turns = getPlanningSteps(contract.planning).length
  const adaptive = contract.planning.depth !== 'deep' && turns === 4
  const latest = progress?.contributions.at(-1)
  const findings = readReplanFindings(contract)
  if (contract.phase === 'plan' && findings) {
    card.append(el('details', {}, el('summary', {}, 'Findings from the previous implementation'),
      el('pre', { class: 'relay-plan-text' }, findings)))
  }
  if (status === 'approved' || status === 'ready') {
    const text = status === 'approved' ? contract.approvedPlan?.text : latest?.notes
    card.append(
      el('strong', {}, status === 'approved' ? 'Approved plan' : 'Proposed plan'),
      el('pre', { class: 'relay-plan-text' }, text ?? ''))
  } else {
    const agent = progress?.currentAgent
    const turn = (progress?.contributions.length ?? 0) + 1
    const description = status === 'running' && agent
      ? `Running turn ${turn} of ${progress!.totalTurns} · ${planningAgentLabel(agent)}`
      : status === 'paused' && agent
        ? `Paused at turn ${turn} of ${progress!.totalTurns} · ${planningAgentLabel(agent)}`
        : status === 'clarification' ? 'Planning paused for your answers.'
        : turns === 1 ? '1 read-only turn. The drafter prepares a plan for approval.'
          : `${adaptive ? '3–4' : turns} read-only turns. Each agent sees the earlier findings.`
    card.append(el('div', { role: 'status' }, description))
    if (progress?.error) card.append(el('div', { class: 'relay-banner error' }, progress.error))
  }
  if (status !== 'approved') {
    if (!progress) {
      const config = contract.planning
      const custom = Boolean(config.critic.disabled) !== Boolean(config.synthesizer.disabled)
      const preset = el('select', { class: 'relay-select', 'aria-label': 'Planning preset', disabled },
        el('option', { value: 'small' }, 'Small feature · 1 turn'),
        el('option', { value: 'team' }, 'Team planning · 3–4 turns'),
        el('option', { value: 'deep' }, 'Deep planning · 8 turns'))
      if (custom) preset.append(el('option', { value: 'custom' }, `Custom · ${turns} turns`))
      preset.value = custom ? 'custom' : turns === 1 ? 'small' : config.depth === 'deep' ? 'deep' : 'team'
      preset.onchange = () => {
        const choice = preset.value
        if (choice === 'small' || choice === 'team' || choice === 'deep') {
          commitContractEdit(current => ({ ...current, planning: applyPlanningPreset(current.planning!, choice) }))
        }
      }
      card.append(el('label', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Planning preset'), preset))
    }
    const settings = el('details', { open: !progress },
      el('summary', {}, 'Planning agents'),
      el('div', { class: 'relay-planning-agents' },
        ...PLANNING_SLOTS.map((slot) => buildPlanningAgentForm(slot, contract.planning![slot], disabled))))
    const saveDefaults = el('button', { class: 'relay-btn small', disabled }, 'Save Planning Defaults')
    saveDefaults.onclick = () => void savePlanningDefaults()
    settings.append(el('div', { class: 'relay-actions relay-planning-defaults' }, saveDefaults))
    card.append(settings)
  }

  if (status === 'ready') {
    const approve = el('button', { class: 'relay-btn primary', disabled }, 'Approve Plan')
    const proposal = latest?.proposal
    const proposedFields = new Set<ProposedField>()
    const approvalHint = el('div', { class: 'relay-meta' })
    if (proposal) {
      const updateApproval = () => {
        const validation = validateContractForImplement(applyPlanningProposal(contract, proposal, [...proposedFields]))
        approve.disabled = disabled || proposal.openQuestions.length > 0 || !validation.ok
        approvalHint.textContent = proposal.openQuestions.length
          ? 'Answer the planning questions to refine the plan before approval.'
          : validation.errors.join(' ')
      }
      const addField = (field: ProposedField, label: string, items: string[]) => {
        if (!items.length) return
        const checkbox = el('input', { type: 'checkbox', disabled })
        checkbox.onchange = () => {
          if (checkbox.checked) proposedFields.add(field)
          else proposedFields.delete(field)
          updateApproval()
        }
        card.append(el('div', {},
          el('label', { class: 'relay-planning-agent-title' }, checkbox, label),
          el('ul', { class: 'relay-log' }, ...items.map((item) => el('li', {}, item)))))
      }
      addField('scope', 'Replace Scope with the suggested paths', proposal.scope)
      addField('edgeCases', 'Add the suggested Edge Cases', proposal.edgeCases)
      if (parseTestCommandSpec(proposal.testCommand).ok) {
        addField('testCommand', 'Use the suggested contract verification command', [proposal.testCommand])
        card.append(el('div', { class: 'relay-meta' }, 'Verification still requires workspace approval.'))
      } else if (proposal.testCommand) {
        card.append(el('div', { class: 'relay-banner warning' }, 'The suggested verification command is unsupported. Keep the current command or refine the plan.'))
      }
      if (proposal.openQuestions.length) card.append(planningQuestions(contract, progress, proposal.openQuestions, disabled))
      updateApproval()
      card.append(approvalHint)
    }
    approve.onclick = () => void runWorkerAction('relay.approvePlan', {
      ...(progress?.proposalToken ? { proposalToken: progress.proposalToken } : {}),
      proposedFields: [...proposedFields]
    })
    card.append(el('div', { class: 'relay-actions' }, approve))
    if (!proposal?.openQuestions.length) {
      card.append(...planningFeedbackControls('Refine Plan', 'What should the agents revise or verify?', disabled))
    }
  } else if (status === 'clarification') {
    const questions = progress?.clarificationQuestions ?? []
    if (questions.length) card.append(planningQuestions(contract, progress, questions, disabled))
  } else if (!complete && status !== 'running') {
    const disable = el('button', { class: 'relay-btn', disabled }, 'Turn Off Planning')
    disable.onclick = () => commitContractEdit((current) => {
      delete current.planning
      delete current.approvedPlan
      return current
    })
    if (canDisable) card.append(el('div', { class: 'relay-actions' }, disable))
  }

  if (progress?.contributions.length) {
    card.append(el('details', { id: 'relay-plan-contributions' },
      el('summary', { id: 'relay-plan-history' }, `Agent contributions (${progress.contributions.length})`),
      ...progress.contributions.map(({ agent, activity, notes, elapsedMs }, index) =>
        el('details', { class: 'relay-plan-turn' },
          el('summary', {}, [`Turn ${index + 1}`, activity, planningAgentLabel(agent), `${Math.ceil(elapsedMs / 1000)}s`].filter(Boolean).join(' · ')),
          el('pre', { class: 'relay-plan-text' }, notes)))))
  }
  return card
}

function buildRoleCard(role: 'implementer' | 'reviewer', contract: RelayContract): HTMLElement {
  const isImpl = role === 'implementer'
  const label = isImpl ? 'Implementer' : 'Reviewer'
  const cfg = isImpl ? contract.implementer : contract.reviewer
  const execMode = isImpl ? contract.implementMode : contract.reviewMode
  const harnesses: HarnessInfo[] = state.pluginState?.harnesses ?? [
    {
      id: 'antigravity',
      label: 'Antigravity (agy)',
      installed: true,
      executablePath: null,
      supportsLaunchModelFlag: true,
      supportsEffortFlag: true,
      supportsHeadlessJson: true
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      installed: true,
      executablePath: null,
      supportsLaunchModelFlag: false,
      supportsEffortFlag: false,
      supportsHeadlessJson: true
    }
  ]

  const harnessSelect = el('select', {
    class: 'relay-select', 'aria-label': `${label} harness`, disabled: docSession?.readOnly
  })
  for (const h of harnesses) {
    const label = h.id === 'openrouter' ? h.label : h.installed ? `${h.label} (installed)` : `${h.label} (not found)`
    const opt = el('option', { value: h.id }, label)
    if (h.id === cfg.harness) opt.selected = true
    harnessSelect.append(opt)
  }
  harnessSelect.onchange = async () => {
    const nextHarness = harnessSelect.value as HarnessId
    commitContractEdit((c) => ({
      ...c,
      [role]: { ...c[role], harness: nextHarness, model: nextHarness === 'openrouter' || cfg.harness === 'openrouter' ? '' : c[role].model },
      ...(nextHarness === 'openrouter' ? { [isImpl ? 'implementMode' : 'reviewMode']: 'headless' } : {})
    }))
    if (nextHarness === 'openrouter') return
    try {
      const res = await callWorker<{ harness: HarnessId; models: ModelOption[] }>(
        'relay.discoverModels',
        { harness: nextHarness }
      )
      if (state.pluginState) {
        state.pluginState.modelsByHarness[nextHarness] = res.models
        render()
      }
    } catch {
      // ignore
    }
  }

  const apiMode = cfg.harness === 'openrouter'
  const { modelControl, effort } = buildModelFields(role, label,
    cfg, docSession?.readOnly ?? false, (config) => {
      commitContractEdit((current) => ({
        ...current,
        [role]: { ...current[role], ...config }
      }), false)
    })

  const modeSelect = el('select', {
    class: 'relay-select', 'aria-label': `${label} execution mode`, disabled: docSession?.readOnly || apiMode
  })
  modeSelect.append(
    el('option', { value: 'interactive' }, 'Interactive Tab (Orca)'),
    el('option', { value: 'headless' }, 'Headless JSON (Background)')
  )
  modeSelect.value = execMode
  modeSelect.onchange = () => {
    const nextMode = modeSelect.value as ExecutionMode
    commitContractEdit((c) => ({
      ...c,
      ...(isImpl ? { implementMode: nextMode } : { reviewMode: nextMode })
    }))
  }

  return el(
    'div',
    { class: 'relay-card' },
    el(
      'div',
      { class: 'relay-header' },
      el('strong', {}, isImpl ? 'Implementer (Clean Session A)' : 'Reviewer (Read-Only Session B)'),
      el('span', { class: 'relay-badge' }, isImpl ? 'Write Scope' : 'Read-Only')
    ),
    el('div', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Harness'), harnessSelect),
    el('div', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Model'), modelControl),
    el(
      'div',
      { class: 'relay-grid-2' },
      el('div', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Effort'), effort),
      el('div', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Execution Mode'), modeSelect)
    )
  )
}

function renderNonRelayGuard(root: HTMLElement): void {
  const initBtn = el(
    'button',
    { class: 'relay-btn primary', disabled: docSession?.readOnly },
    'Initialize as Relay Contract'
  )
  initBtn.onclick = () => {
    if (!docSession || docSession.readOnly) return
    const initialized = initializeRelayFromMarkdown(state.rawText)
    const serialized = serializeRelayMarkdown(initialized)
    applyRawDocument(serialized)
    docSession.change(serialized)
    render()
  }

  root.replaceChildren(
    el(
      'div',
      { class: 'relay-card relay-empty-card' },
      el('strong', { style: 'font-size: 16px;' }, 'Not a Relay Contract yet'),
      el(
        'p',
        { style: 'margin: 0;' },
        'This Markdown file does not declare relayVersion: 1 in frontmatter. Your file has not been modified.'
      ),
      el(
        'p',
        { style: 'margin: 0; color: var(--orca-muted-foreground, #9ca3af);' },
        'Switch back to Source view to edit it as normal Markdown, or initialize it as a Dorca contract.'
      ),
      el('div', { class: 'relay-actions' }, initBtn)
    )
  )
}

function revealWorkflowField(id: string): void {
  const field = document.getElementById(id)
  if (field) {
    const headerHeight = document.querySelector<HTMLElement>('.relay-workflow')?.offsetHeight ?? 0
    field.style.scrollMarginTop = `${headerHeight + 16}px`
  }
  field?.focus({ preventScroll: true })
  field?.scrollIntoView({ block: 'start' })
}

function workflowButton(label: string, action: () => void, style = '', disabled = false): HTMLButtonElement {
  const button = el('button', { type: 'button', class: `relay-btn ${style}`, disabled }, label)
  button.onclick = action
  return button
}

function buildWorkflowStatus(
  contract: RelayContract,
  view: WorkflowView,
  handlers: Record<WorkflowAction, () => void>,
  stop: HTMLButtonElement | null,
  busy: boolean
): HTMLElement {
  const current = WORKFLOW_STEPS.findIndex(([key]) => key === view.step)
  const complete = view.tone === 'complete'
  const steps = WORKFLOW_STEPS.map(([key, label], index) => {
    const active = !complete && index === current
    const skipped = !active && (!contract.planning && (key === 'plan' || key === 'approve') ||
      key === 'fix' && (complete || current > index) && contract.fixRound === 0)
    const done = !skipped && (complete || index < current)
    const status = active ? 'current' : done ? 'complete' : skipped ? 'skipped' : 'upcoming'
    return el('li', { class: `relay-milestone ${status}`, 'aria-current': active ? 'step' : undefined,
      'aria-label': `${label}, ${status}` },
    el('span', { class: 'relay-milestone-mark', 'aria-hidden': 'true' }, done ? '✓' : skipped ? '–' : String(index + 1)),
    el('span', {}, label))
  })
  const statusLabel = { working: 'Working', attention: 'Your turn', stopped: 'Attention needed', complete: 'Complete' }[view.tone]
  const primary = view.action
    ? workflowButton(view.action[1], handlers[view.action[0]], 'next', busy && view.action[0] !== 'openSession')
    : null
  return el('div', { id: 'relay-workflow-status', class: `relay-workflow-status ${view.tone}` },
    el('ol', { class: 'relay-milestones', 'aria-label': 'Contract stages' }, ...steps),
    el('div', { class: 'relay-next-step' },
      el('div', { class: 'relay-next-message', role: 'status', 'aria-live': 'polite' },
        el('div', { class: 'relay-next-heading' },
          el('span', { class: 'relay-signal' }, el('span', { class: 'relay-signal-dot', 'aria-hidden': 'true' }), statusLabel),
          el('strong', {}, view.title)),
        view.detail ? el('div', { class: 'relay-next-detail' }, view.detail) : null),
      primary || stop ? el('div', { class: 'relay-actions' }, primary, stop) : null))
}

function render(workflowOnly = false): void {
  const root = document.getElementById('app')
  if (!root) return

  if (!state.isRelay || !state.contract) {
    renderNonRelayGuard(root)
    return
  }

  const contract = state.contract
  const readOnly = docSession?.readOnly ?? false
  const boundToContract = editorTarget?.relayId === contract.id
  const workerForContract = boundToContract && matchesEditorContractTarget(editorTarget, state.pluginState)
    ? state.pluginState : null
  const candidateProgress = workerForContract?.planningProgress
  const progress = candidateProgress?.brief === planningBrief(parseRelayMarkdown(state.rawText).contract ?? contract)
    ? candidateProgress : undefined
  const planningApproved = progress?.status === 'approved'
  const planningRequired = Boolean(contract.planning || workerForContract?.activeContract?.planning || candidateProgress)
  const planningPending = contract.phase === 'plan' && planningRequired && !planningApproved
  const briefLocked = readOnly || candidateProgress?.status === 'running'
  const validation = validateContractForImplement(contract)
  const canFixMore = contract.fixRound < contract.maxFixRounds
  const hasCounterexample = contract.review.verdict === 'FAIL' && Boolean(contract.review.counterexample)
  const workerError = !state.runningAction ? workerForContract?.lastError : null
  const actionError = state.errorMessage ?? workerError
  const workerSession = workerForContract?.activeSession
  const sessionInProgress = workerSession?.mode === 'interactive' && Boolean(workerSession.terminalId) &&
    (workerSession.state === 'working' || workerSession.state === 'waiting' || workerSession.state === 'blocked' || workerSession.awaitingHandoff === true)
  const busyElsewhere = Boolean(state.pluginState?.busy && (!workerForContract || state.pluginState.backgroundTurnElsewhere))
  const isBusy = state.runningAction || Boolean(state.pluginState?.busy) || sessionInProgress
  const verification = parseTestCommandSpec(contract.testCommand)
  const focused = contract.focusedTestCommand ? parseTestCommandSpec(contract.focusedTestCommand) : null
  const fullSuitePassed = hasPassingFullSuite(contract, workerForContract?.lastTestRun, workerForContract?.activeRelativePath)
  const verificationReady = workerForContract?.verificationApproval
    ? verification.ok && verification.spec.display === workerForContract.verificationApproval.command
      && (!focused || (focused.ok && focused.spec.display === workerForContract.verificationApproval.focusedCommand))
    : undefined
  const workerOperation = workerForContract?.operation
  const operation: ContractOperation | undefined = state.startingOperation && workerOperation?.state !== 'running'
    ? { kind: state.startingOperation, state: 'running' } : workerOperation
  const view = getWorkflowView(contract, {
    planning: progress, requiresPlanning: planningRequired, operation, session: workerSession,
    busyElsewhere, readOnly, verificationReady, fullSuitePassed, error: actionError,
    needsSavedTarget: !boundToContract || editorTarget?.workspaceId !== state.pluginState?.workspaceId
  })
  const replanWithFindings = canReplanWithFindings(contract)
  const handlers: Record<WorkflowAction, () => void> = {
    goal: () => revealWorkflowField('relay-goal'),
    edgeCases: () => {
      if (!contract.edgeCases.length) document.getElementById('relay-add-edge-case')?.click()
      revealWorkflowField('relay-edge-case-0')
    },
    plan: () => revealWorkflowField(document.getElementById('relay-planning-questions') ? 'relay-planning-questions' : 'relay-planning'),
    verification: () => revealWorkflowField('relay-verification'),
    fullTests: () => void runWorkerAction('relay.runTests'),
    runPlanning: () => void runWorkerAction('relay.runPlanning'),
    runImplement: () => void runWorkerAction('relay.runImplement'),
    runReview: () => void runWorkerAction('relay.runReview'),
    fix: () => void runWorkerAction('relay.convertCounterexampleAndFix'),
    replan: () => void runWorkerAction('relay.gateDecision', { decision: replanWithFindings ? 'replanWithFindings' : 'replan' }),
    accept: () => void runWorkerAction('relay.gateDecision', { decision: 'accept' }),
    openSession: () => void runWorkerAction('relay.gateDecision', { decision: 'resumeSession' }),
    capture: () => void runWorkerAction('relay.captureVerdict'),
    refresh: () => void refreshPluginState()
  }
  const stopAgent = sessionInProgress && !state.pluginState?.busy && workerForContract?.canStopInteractive
  const stopRun = Boolean(!busyElsewhere && workerForContract?.busy &&
    (workerForContract.operation?.state === 'running' || progress?.status === 'running'))
  const stop = !readOnly && (stopAgent || stopRun) ? workflowButton(stopAgent ? 'Stop agent' : 'Stop run', async () => {
    if (stop) stop.disabled = true
    try {
      const result = await window.orca.plugin.request('relay.cancelAction', {
        workspaceId: workerForContract?.workspaceId ?? undefined,
        relativePath: workerForContract?.activeRelativePath ?? undefined,
        relayId: contract.id,
        ...(stopAgent && workerSession?.terminalId ? { terminalId: workerSession.terminalId } : {})
      })
      if (result.ok) return
      state.errorMessage = result.message
    } catch (err) {
      state.errorMessage = err instanceof Error ? err.message : String(err)
    }
    render()
  }, 'stop') : null
  if (stopAgent && stop) stop.title = 'Stops the running agent and closes its Orca terminal'
  const fallbackDetail = actionError ?? state.statusMessage ?? undefined
  const status = buildWorkflowStatus(contract, view.detail || !fallbackDetail ? view : { ...view, detail: fallbackDetail },
    handlers, stop, isBusy)
  if (workflowOnly) {
    document.getElementById('relay-workflow-status')?.replaceWith(status)
    return
  }

  // Title input
  const titleInput = el('input', {
    class: 'relay-title-input',
    type: 'text',
    'aria-label': 'Contract title',
    value: contract.title,
    disabled: briefLocked
  })
  titleInput.onchange = () => {
    commitContractEdit((c) => ({ ...c, title: titleInput.value.trim() || 'Untitled Relay Contract' }))
  }

  // Max Fix Rounds selector
  const maxFixSelect = el('select', {
    class: 'relay-select',
    'aria-label': 'Maximum fix rounds',
    style: 'width: auto;',
    disabled: readOnly
  })
  for (const r of [0, 1, 2] as MaxFixRounds[]) {
    const opt = el('option', { value: String(r) }, `Max Fix: ${r}`)
    if (r === contract.maxFixRounds) opt.selected = true
    maxFixSelect.append(opt)
  }
  maxFixSelect.onchange = () => {
    const val = Number(maxFixSelect.value) as MaxFixRounds
    commitContractEdit((c) => ({ ...c, maxFixRounds: val }))
  }

  // Auto-Review toggle
  const autoReviewCheckbox = el('input', {
    type: 'checkbox',
    checked: Boolean(contract.autoReview),
    disabled: readOnly
  })
  autoReviewCheckbox.onchange = () => {
    commitContractEdit((c) => ({
      ...c,
      autoReview: autoReviewCheckbox.checked
    }))
  }
  const autoReviewToggle = el(
    'label',
    { class: 'relay-toggle', title: 'Automatically launch Review when Implement finishes' },
    autoReviewCheckbox,
    'Auto-Review after Implement or Fix'
  )

  // Goal
  const goalTextarea = el('textarea', {
    id: 'relay-goal',
    class: 'relay-textarea',
    placeholder: DEFAULT_GOAL_PLACEHOLDER,
    disabled: briefLocked
  })
  goalTextarea.value = contract.goal
  goalTextarea.oninput = () => {
    commitContractEdit((c) => ({ ...c, goal: goalTextarea.value }), false)
    render(true)
  }
  goalTextarea.onchange = () => {
    if (candidateProgress) render()
  }

  // Scope list
  const scopeList = el('div', { class: 'relay-list' })
  contract.scope.forEach((item, idx) => {
    const inp = el('input', { class: 'relay-input', type: 'text', value: item, disabled: briefLocked })
    inp.onchange = () => {
      commitContractEdit((c) => {
        const next = [...c.scope]
        next[idx] = inp.value
        return { ...c, scope: next }
      })
    }
    const delBtn = el('button', { class: 'relay-btn small', disabled: briefLocked }, 'Remove')
    delBtn.onclick = () => {
      commitContractEdit((c) => ({
        ...c,
        scope: c.scope.filter((_, i) => i !== idx)
      }))
    }
    scopeList.append(el('div', { class: 'relay-list-row' }, inp, delBtn))
  })
  const addScopeBtn = el('button', { class: 'relay-btn small', disabled: briefLocked }, '+ Add Scope Item')
  addScopeBtn.onclick = () => {
    commitContractEdit((c) => ({ ...c, scope: [...c.scope, 'New scope item'] }))
  }

  // Edge cases list
  const edgeList = el('div', { class: 'relay-list' })
  contract.edgeCases.forEach((edge, idx) => {
    const cb = el('input', {
      type: 'checkbox',
      checked: edge.checked,
      disabled: briefLocked
    })
    cb.onchange = () => {
      commitContractEdit((c) => {
        const next = [...c.edgeCases]
        next[idx] = { ...next[idx]!, checked: cb.checked }
        return { ...c, edgeCases: next }
      })
    }
    const inp = el('input', {
      id: `relay-edge-case-${idx}`,
      class: 'relay-input',
      type: 'text',
      value: edge.text,
      disabled: briefLocked
    })
    inp.onchange = () => {
      commitContractEdit((c) => {
        const next = [...c.edgeCases]
        next[idx] = { ...next[idx]!, text: inp.value }
        return { ...c, edgeCases: next }
      })
    }
    const delBtn = el('button', { class: 'relay-btn small', disabled: briefLocked }, 'Remove')
    delBtn.onclick = () => {
      commitContractEdit((c) => ({
        ...c,
        edgeCases: c.edgeCases.filter((_, i) => i !== idx)
      }))
    }
    edgeList.append(el('div', { class: 'relay-list-row' }, cb, inp, delBtn))
  })
  const addEdgeBtn = el('button', { id: 'relay-add-edge-case', class: 'relay-btn small', disabled: briefLocked }, '+ Add Edge Case')
  addEdgeBtn.onclick = () => {
    commitContractEdit((c) => ({
      ...c,
      edgeCases: [...c.edgeCases, { text: 'Describe edge case...', checked: false }]
    }))
  }

  // Verification
  const testCmdInput = el('input', {
    class: 'relay-input relay-mono',
    type: 'text',
    value: contract.testCommand,
    placeholder: 'e.g. npm test',
    disabled: briefLocked
  })
  testCmdInput.onchange = () => {
    commitContractEdit((c) => ({ ...c, testCommand: testCmdInput.value.trim(), lastTestStatus: 'not run' }))
  }
  const focusedCmdInput = el('input', { class: 'relay-input relay-mono', type: 'text',
    value: contract.focusedTestCommand ?? '', placeholder: 'e.g. pytest tests/test_usage.py', disabled: briefLocked })
  focusedCmdInput.onchange = () => {
    commitContractEdit(c => {
      const next = { ...c }
      const cmd = focusedCmdInput.value.trim()
      if (cmd) next.focusedTestCommand = cmd
      else delete next.focusedTestCommand
      return next
    })
  }
  const suggestedFocus = suggestFocusedTestCommand(contract)
  const useFocus = suggestedFocus ? workflowButton(`Use ${suggestedFocus}`, () =>
    commitContractEdit(c => ({ ...c, focusedTestCommand: suggestedFocus })), '', briefLocked) : null
  const runTestsBtn = el(
    'button',
    { class: 'relay-btn', disabled: readOnly || isBusy },
    'Run full suite'
  )
  runTestsBtn.onclick = () => void runWorkerAction('relay.runTests')

  // Review Verdict & Counterexample card
  const verdictTone =
    contract.review.verdict === 'PASS'
      ? 'success'
      : contract.review.verdict === 'FAIL'
        ? 'danger'
        : ''

  const captureBtn = el(
    'button',
    { class: 'relay-btn small', disabled: isBusy },
    'Capture from Reviewer Terminal'
  )
  captureBtn.onclick = () => void runWorkerAction('relay.captureVerdict')

  const togglePasteBtn = el(
    'button',
    { class: 'relay-btn small' },
    state.pasteVerdictOpen ? 'Hide Verdict JSON' : 'Paste Verdict JSON'
  )
  togglePasteBtn.onclick = () => {
    state.pasteVerdictOpen = !state.pasteVerdictOpen
    render()
  }

  const pasteArea = el('textarea', {
    class: 'relay-textarea relay-mono',
    placeholder: '{"verdict":"FAIL","summary":"...","evidence":"...","findings":[{"id":"issue-1","summary":"...","evidence":"...","input":"...","expected":"...","actual":"...","fileHint":"..."}],"resolvedFindings":[]}'
  })
  pasteArea.value = state.pasteVerdictText
  pasteArea.oninput = () => {
    state.pasteVerdictText = pasteArea.value
  }
  const applyPasteBtn = el('button', { class: 'relay-btn small primary' }, 'Apply Verdict JSON')
  applyPasteBtn.onclick = () =>
    void runWorkerAction('relay.captureVerdict', { rawText: state.pasteVerdictText })

  const findingNodes = openReviewFindings(contract.review).map(finding =>
    el('div', { class: 'relay-banner warning' },
      el('strong', {}, contract.review.findings ? `${finding.id} · ${finding.summary}` : 'Counterexample'),
      el('div', { class: 'relay-kv', style: 'margin-top: 6px;' },
        ...[['Evidence', finding.evidence], ['Input', finding.input], ['Expected', finding.expected],
          ['Actual', finding.actual], ['File', finding.fileHint], ['Added to test targets', finding.convertedToTest ? 'Yes' : 'No']]
          .flatMap(([key, value]) => [el('span', { class: 'relay-kv-key' }, key!), el('span', {}, value || '-')])
      )
    ))

  const scopeDrift = workerForContract?.scopeDrift ?? []
  const scopeDriftNode =
    scopeDrift.length > 0
      ? el(
          'div',
          { class: 'relay-banner warning' },
          el('strong', {}, 'Scope Drift'),
          el('div', { style: 'margin-top: 4px;' }, `Changed outside Scope: ${scopeDrift.join(', ')}`)
        )
      : null

  const commitHandoffMsg =
    contract.phase === 'accepted'
      ? workerForContract?.suggestedCommitMessage ||
        buildSuggestedCommitMessage(contract)
      : null
  const commitHandoffNode = commitHandoffMsg
    ? el(
        'div',
        { class: 'relay-banner success' },
        el('strong', {}, 'Commit Handoff'),
        el('pre', { class: 'relay-commit-block' }, commitHandoffMsg)
      )
    : null

  const reviewCard = el(
    'div',
    { class: 'relay-card' },
    el(
      'div',
      { class: 'relay-header' },
      el('strong', {}, 'Read-Only Review Verdict'),
      el(
        'div',
        { class: 'relay-actions' },
        el('span', { class: `relay-badge ${verdictTone}` }, contract.review.verdict),
        captureBtn,
        togglePasteBtn
      )
    ),
    el(
      'div',
      { class: 'relay-kv' },
      el('span', { class: 'relay-kv-key' }, 'Summary'),
      el('span', {}, contract.review.summary || 'Pending review'),
      el('span', { class: 'relay-kv-key' }, 'Evidence'),
      el('span', { class: 'relay-mono' }, contract.review.evidence || '-')
    ),
    ...findingNodes,
    ...(contract.review.resolvedFindings ?? []).map(item => el('div', { class: 'relay-field' },
      el('strong', {}, 'Verified fix · ' + item.id), el('span', {}, item.evidence))),
    scopeDriftNode,
    commitHandoffNode,
    state.pasteVerdictOpen
      ? el('div', { class: 'relay-field' }, pasteArea, el('div', { class: 'relay-actions' }, applyPasteBtn))
      : null
  )

  const roleCards = el(
    'div',
    { class: 'relay-grid-2' },
    buildRoleCard('implementer', contract),
    buildRoleCard('reviewer', contract)
  )
  const startFresh = el('button', {
    class: 'relay-btn', disabled: isBusy || isNewRelayTemplate(state.rawText),
    title: 'Open a blank contract using your saved defaults'
  }, 'Start Fresh')
  startFresh.onclick = () => void runWorkerAction('relay.createContract')
  const next = view.action?.[0]
  const canImplement = !readOnly && !isBusy && validation.ok && (!planningRequired || planningApproved)
  const canReview = !readOnly && !isBusy && (contract.phase !== 'plan' || !planningRequired)
  const canAccept = !readOnly && !isBusy && fullSuitePassed &&
    (contract.phase === 'gate' || (!planningRequired && contract.phase !== 'plan' && contract.phase !== 'accepted'))
  const dockerApproval = verificationReady === false && verification.ok && (!focused || focused.ok) && workerForContract?.workspacePath &&
    workerForContract.activeRelativePath
    ? workflowButton('Approve in Docker', () => void runWorkerAction('relay.approveVerification', {
        workspacePath: workerForContract.workspacePath,
        command: verification.spec.display,
        ...(focused?.ok ? { focusedCommand: focused.spec.display } : {}),
        mode: 'docker'
      }), '', readOnly || isBusy)
    : null
  // Assemble document view
  const children: HTMLElement[] = [
    el(
      'section',
      { class: 'relay-card relay-workflow', 'aria-label': 'Contract progress' },
      el(
        'div',
        { class: 'relay-header relay-workflow-title' },
        titleInput,
        startFresh
      ),
      status,
      el('details', { class: 'relay-workflow-options' }, el('summary', {}, 'Workflow options'),
        el('div', { class: 'relay-actions' }, maxFixSelect, autoReviewToggle,
          canImplement && next !== 'runImplement' && contract.phase !== 'accepted'
            ? workflowButton('Run Implement', handlers.runImplement) : null,
          canReview && next !== 'runReview' && contract.phase !== 'accepted'
            ? workflowButton('Run Read-Only Review', handlers.runReview) : null,
          canReview && next !== 'fix' && hasCounterexample && canFixMore && contract.phase !== 'fix' && contract.phase !== 'accepted'
            ? workflowButton(contract.review.findings ? 'Fix blocking findings' : 'Convert Counterexample & Fix', handlers.fix) : null,
          canAccept && next !== 'accept' ? workflowButton('Accept', handlers.accept) : null,
          !readOnly && !isBusy && next !== 'replan' && contract.phase !== 'plan' && contract.phase !== 'accepted'
            ? workflowButton(replanWithFindings ? 'Replan with Findings' : 'Replan', handlers.replan) : null,
          !isBusy && next !== 'openSession' && workerForContract?.resumableSession
            ? workflowButton('Resume Session', handlers.openSession) : null))
    ),
    contract.phase === 'plan' && !contract.planning && buildPlanningCard(contract, undefined, readOnly || isBusy, true),
    !planningPending && roleCards,
    el(
      'div',
      { class: 'relay-card' },
      el('strong', {}, 'Goal'),
      goalTextarea,
      el('div', { class: 'relay-header' }, el('strong', {}, 'Scope'), addScopeBtn),
      scopeList,
      el(
        'div',
        { class: 'relay-header' },
        el('strong', {}, 'Edge Cases (at least 1 required before Implement)'),
        addEdgeBtn
      ),
      edgeList
    ),
    Boolean(contract.planning) && (contract.phase === 'plan' || planningApproved) &&
      buildPlanningCard(contract, progress, readOnly || isBusy, !candidateProgress),
    planningPending && roleCards,
    el(
      'div',
      { class: 'relay-card', id: 'relay-verification', tabindex: '-1' },
      el(
        'div',
        { class: 'relay-header' },
        el('strong', {}, 'Verification'),
        runTestsBtn
      ),
      el('label', {}, 'Full suite', testCmdInput),
      el('label', {}, 'Focused tests for fixes (optional)', focusedCmdInput),
      useFocus,
      el('div', { class: 'relay-meta' }, `Last run: ${contract.lastTestStatus}`),
      verificationReady === false
        ? el('div', { class: 'relay-banner warning' }, 'Approve the saved command to run verification. For local execution or Docker settings, use the Dorca sidebar.',
            dockerApproval ? el('div', { class: 'relay-actions' }, dockerApproval) : null)
        : null,
      workerForContract?.lastTestRun?.outputExcerpt
        ? el('details', { open: !workerForContract.lastTestRun.passed }, el('summary', {}, 'Test output'),
          el('pre', { class: 'relay-plan-text' }, workerForContract.lastTestRun.outputExcerpt))
        : null
    ),
    reviewCard,
    el(
      'div',
      { class: 'relay-card' },
      el('strong', {}, 'Handoff Log'),
      contract.phase === 'plan' && contract.planning && !planningApproved
        ? el('div', { class: 'relay-meta' }, 'Plan approval is recorded here. Each completed planning turn appears under Agent contributions.') : null,
      contract.phase === 'plan' && progress?.contributions.length
        ? el('div', { class: 'relay-actions' }, workflowButton(
          `View ${progress.contributions.length} completed planning ${progress.contributions.length === 1 ? 'turn' : 'turns'}`, () => {
            const details = document.querySelector<HTMLDetailsElement>('#relay-plan-contributions')
            if (details) details.open = true
            revealWorkflowField('relay-plan-history')
          })) : null,
      el(
        'ul',
        { class: 'relay-log' },
        ...contract.handoffLog.map((entry) => el('li', { class: 'relay-mono' }, entry))
      )
    )
  ].filter((x): x is HTMLElement => Boolean(x))

  root.replaceChildren(...children)
}

export async function startEditor(): Promise<void> {
  if (!window.orca?.document) return

  docSession = await window.orca.document.session<string>({
    decode: (content) => (content.kind === 'text' ? content.text : ''),
    encode: (text) => ({ kind: 'text', text }),
    merge: (base, outside, mine) => mergeRelayDocuments(base, outside, mine),
    debounceMs: 250
  })

  const initialText = docSession.value
  if (!docSession.readOnly && isNewRelayTemplate(initialText)) {
    try {
      const draft = await callWorker<{ markdown: string }>('relay.newContractDraft')
      if (docSession.value === initialText) {
        docSession.change(draft.markdown)
      }
    } catch (err) {
      state.errorMessage = err instanceof Error ? err.message : String(err)
    }
  }
  applyRawDocument(docSession.value)
  render()

  docSession.onReplace((nextRaw) => {
    if (nextRaw === state.rawText) return
    applyRawDocument(nextRaw)
    render()
  })

  const isEditingActiveField = (): boolean => {
    const active = document.activeElement
    const root = document.getElementById('app')
    return (
      active instanceof HTMLElement &&
      Boolean(root?.contains(active)) &&
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || Boolean(active.closest('.relay-model-control')))
    )
  }

  window.orca.plugin.on('relay.stateChanged', (nextState) => {
    state.pluginState = nextState
    if (backgroundAction && backgroundAction.relayId === state.contract?.id &&
        matchesEditorContractTarget(backgroundAction, nextState) && !nextState.busy) {
      state.statusMessage = nextState.lastNotice
      state.errorMessage = nextState.lastError
      backgroundAction = null
    }
    render(isEditingActiveField())
  })

  await refreshPluginState()
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && window.orca?.document) {
  void startEditor()
}
