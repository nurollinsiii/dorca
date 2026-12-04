import type { EditorSession } from 'orca/frame'
import type { HarnessInfo, ModelOption } from '../harnesses'
import type { RelayCommandResult, RelayPluginState } from '../protocol'
import {
  DEFAULT_PLANNING,
  PLANNING_HARNESSES,
  PLANNING_DEFAULTS_KEY,
  PLANNING_SLOTS,
  getPlanningSteps,
  canReplanWithFindings,
  readReplanFindings,
  planningBrief,
  planningConfigFields,
  type PlanningAgent,
  type PlanningAgentConfig,
  type PlanningProgress,
  type PlanningSlot
} from '../planning'
import {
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
  type RelayContract,
  type RelayPhase
} from '../relay-format'
import {
  extractModelEffortSuffix,
  reconcileModelAndEffort,
  type EffortLevel,
  type ExecutionMode,
  type HarnessId,
  type MaxFixRounds
} from '../security'

const PHASES: { id: RelayPhase; label: string }[] = [
  { id: 'plan', label: '1. Plan' },
  { id: 'implement', label: '2. Implement' },
  { id: 'review', label: '3. Review' },
  { id: 'fix', label: '4. Fix' },
  { id: 'gate', label: '5. Gate' },
  { id: 'accepted', label: 'Accepted' }
]

interface EditorViewState {
  rawText: string
  isRelay: boolean
  contract: RelayContract | null
  pluginState: RelayPluginState | null
  statusMessage: string | null
  errorMessage: string | null
  runningAction: boolean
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
  pasteVerdictOpen: false,
  pasteVerdictText: ''
}

let backgroundRelayId: string | null = null
let planningFeedback = ''
let newTemplateDraft = false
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
    state.pluginState = await callWorker<RelayPluginState>(
      'relay.getState', state.contract ? { selectRelayId: state.contract.id } : undefined
    )
  } catch {
    // Worker may still be starting or unavailable in offline tests
  }
  render()
}

async function runWorkerAction(
  method:
    | 'relay.createContract'
    | 'relay.runTests'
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
  state.runningAction = true
  state.errorMessage = null
  state.statusMessage = null
  render()

  try {
    if (method !== 'relay.createContract' && docSession && !docSession.readOnly) {
      await docSession.flush()
    }
    const background = method === 'relay.runPlanning' || (method === 'relay.runReview'
      ? state.contract.reviewer.harness === 'openrouter'
      : (method === 'relay.runImplement' || method === 'relay.convertCounterexampleAndFix') &&
        state.contract.implementer.harness === 'openrouter')
    const relativePath = state.pluginState?.activeContract?.id === state.contract.id
      ? state.pluginState.activeRelativePath : null
    const res = await callWorker<RelayCommandResult>(method, method === 'relay.createContract' ? {} : {
      relayId: state.contract.id,
      ...(relativePath ? { relativePath } : {}),
      contract: state.contract,
      background,
      rawMarkdown: state.rawText,
      ...extraPayload
    })

    state.pluginState = res.state
    backgroundRelayId = res.ok && background && res.state.busy ? state.contract.id : null
    if (method !== 'relay.createContract' && res.updatedMarkdown && docSession && !docSession.readOnly &&
        res.updatedMarkdown !== state.rawText) {
      applyRawDocument(res.updatedMarkdown)
      docSession.change(res.updatedMarkdown)
    }
    if (res.ok) {
      state.statusMessage = res.message
      if (method === 'relay.runPlanning') {
        newTemplateDraft = false
        planningFeedback = ''
      }
    } else {
      state.errorMessage = res.message
    }
  } catch (err) {
    state.errorMessage = err instanceof Error ? err.message : String(err)
  } finally {
    state.runningAction = false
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
    state.statusMessage = 'Saved these planning agents for new contracts.'
  } catch (err) {
    state.errorMessage = err instanceof Error ? err.message : String(err)
  }
  render()
}

function buildPlanningCard(
  contract: RelayContract,
  progress: PlanningProgress | undefined,
  disabled: boolean,
  canDisable: boolean
): HTMLElement {
  const card = el('section', { class: 'relay-card', 'aria-label': 'Sequential Planning' },
    el('strong', {}, 'Sequential Planning'))
  if (!contract.planning) {
    const enable = el('button', { class: 'relay-btn', disabled }, 'Set up Sequential Planning')
    enable.onclick = () => commitContractEdit((current) => ({ ...current, planning: DEFAULT_PLANNING }))
    card.append(
      el('div', {}, 'Have Claude Code, Antigravity, and Codex draft, challenge, and refine your plan before you approve it.'),
      el('div', { class: 'relay-actions' }, enable))
    return card
  }

  const status = progress?.status
  const complete = status === 'ready' || status === 'approved'
  const turns = getPlanningSteps(contract.planning).length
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
        : turns === 1 ? '1 read-only turn. The drafter prepares a plan for approval.'
          : `${turns} read-only turns. Each agent sees the earlier findings.`
    card.append(el('div', { role: 'status' }, description))
    if (progress?.error) card.append(el('div', { class: 'relay-banner error' }, progress.error))
  }
  if (status !== 'approved') {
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
    approve.onclick = () => void runWorkerAction('relay.approvePlan')
    const feedback = el('textarea', { class: 'relay-textarea', 'aria-label': 'Refinement feedback',
      placeholder: 'What should the agents revise or verify?', disabled })
    feedback.value = planningFeedback
    const refine = el('button', { class: 'relay-btn', disabled: disabled || !planningFeedback.trim() }, 'Refine Plan')
    feedback.oninput = () => {
      planningFeedback = feedback.value
      refine.disabled = disabled || !planningFeedback.trim()
    }
    refine.onclick = () => void runWorkerAction('relay.runPlanning', { feedback: planningFeedback.trim() })
    card.append(el('div', { class: 'relay-actions' }, approve), feedback, el('div', { class: 'relay-actions' }, refine))
  } else if (!complete && status !== 'running') {
    const goal = contract.goal.trim()
    const run = el('button', {
      class: 'relay-btn primary', disabled: disabled || !goal || goal === DEFAULT_GOAL_PLACEHOLDER
    }, status === 'paused' ? 'Resume Planning' : 'Run Planning')
    run.onclick = () => void runWorkerAction('relay.runPlanning')
    const disable = el('button', { class: 'relay-btn', disabled }, 'Turn Off Planning')
    disable.onclick = () => commitContractEdit((current) => {
      delete current.planning
      delete current.approvedPlan
      return current
    })
    card.append(el('div', { class: 'relay-actions' }, run, canDisable ? disable : null))
    if (!goal || goal === DEFAULT_GOAL_PLACEHOLDER) {
      card.append(el('div', { class: 'relay-meta' }, 'Describe your goal to start planning.'))
    } else if (!validateContractForImplement(contract).ok) {
      card.append(el('div', { class: 'relay-meta' }, 'Add an edge case now so the agents can plan how to verify it.'))
    }
  }

  if (progress?.contributions.length) {
    card.append(el('details', {},
      el('summary', {}, `Agent contributions (${progress.contributions.length})`),
      ...progress.contributions.map(({ agent, notes, elapsedMs }, index) =>
        el('details', { class: 'relay-plan-turn' },
          el('summary', {}, `Turn ${index + 1} · ${planningAgentLabel(agent)} · ${Math.ceil(elapsedMs / 1000)}s`),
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

function render(): void {
  const root = document.getElementById('app')
  if (!root) return

  if (!state.isRelay || !state.contract) {
    renderNonRelayGuard(root)
    return
  }

  const contract = state.contract
  const readOnly = docSession?.readOnly ?? false
  const workerForContract = state.pluginState?.activeContract?.id === contract.id ? state.pluginState : null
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
  const workerError = !state.runningAction && state.pluginState?.activeContract?.id === contract.id
    ? state.pluginState.lastError
    : null
  const actionError = state.errorMessage ?? workerError

  // Title input
  const titleInput = el('input', {
    class: 'relay-title-input',
    type: 'text',
    value: contract.title,
    disabled: briefLocked
  })
  titleInput.onchange = () => {
    commitContractEdit((c) => ({ ...c, title: titleInput.value.trim() || 'Untitled Relay Contract' }))
  }

  // Max Fix Rounds selector
  const maxFixSelect = el('select', {
    class: 'relay-select',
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
    'Auto-Review on Done'
  )

  const isBusy = state.runningAction || Boolean(state.pluginState?.busy)

  // Top action buttons
  const runImplBtn = el(
    'button',
    {
      class: 'relay-btn primary',
      disabled: readOnly || isBusy || !validation.ok || (planningRequired && !planningApproved)
    },
    isBusy ? 'Running...' : 'Run Implement'
  )
  runImplBtn.onclick = () => void runWorkerAction('relay.runImplement')

  const runReviewBtn = el(
    'button',
    {
      class: 'relay-btn',
      disabled: readOnly || isBusy
    },
    'Run Read-Only Review'
  )
  runReviewBtn.onclick = () => void runWorkerAction('relay.runReview')

  const fixBtn = el(
    'button',
    {
      class: 'relay-btn primary',
      disabled: readOnly || isBusy || !hasCounterexample || !canFixMore
    },
    `Convert Counterexample & Fix (${contract.fixRound}/${contract.maxFixRounds})`
  )
  fixBtn.onclick = () => void runWorkerAction('relay.convertCounterexampleAndFix')

  const acceptBtn = el(
    'button',
    { class: 'relay-btn', disabled: readOnly || isBusy },
    'Accept'
  )
  acceptBtn.onclick = () => void runWorkerAction('relay.gateDecision', { decision: 'accept' })

  const replanWithFindings = canReplanWithFindings(contract)
  const replanBtn = el(
    'button',
    { class: 'relay-btn', disabled: readOnly || isBusy ||
        (replanWithFindings && workerForContract?.activeSession?.state === 'working') },
    replanWithFindings ? 'Replan with Findings' : 'Replan'
  )
  replanBtn.onclick = () => void runWorkerAction('relay.gateDecision', {
    decision: replanWithFindings ? 'replanWithFindings' : 'replan'
  })

  const resumeBtn = el(
    'button',
    { class: 'relay-btn', disabled: isBusy },
    'Resume Session'
  )
  resumeBtn.onclick = () => void runWorkerAction('relay.gateDecision', { decision: 'resumeSession' })

  const cancelBtn = isBusy
    ? el(
        'button',
        { class: 'relay-btn danger' },
        'Cancel'
      )
    : null
  if (cancelBtn) {
    cancelBtn.onclick = () => void window.orca?.plugin?.request('relay.cancelAction', {})
  }

  // Stepper
  const phaseIdx = PHASES.findIndex((p) => p.id === contract.phase)
  const stepper = el('div', { class: 'relay-stepper' })
  PHASES.forEach((p, idx) => {
    const cls =
      idx === phaseIdx ? 'relay-step active' : idx < phaseIdx ? 'relay-step done' : 'relay-step'
    const label = p.id === 'fix' ? `4. Fix (${contract.fixRound}/${contract.maxFixRounds})`
      : p.id === 'plan' && contract.planning ? '1. Sequential Planning' : p.label
    stepper.append(el('span', { class: cls }, label))
  })

  // Goal
  const goalTextarea = el('textarea', {
    class: 'relay-textarea',
    placeholder: DEFAULT_GOAL_PLACEHOLDER,
    disabled: briefLocked
  })
  goalTextarea.value = contract.goal
  goalTextarea.onchange = () => {
    commitContractEdit((c) => ({ ...c, goal: goalTextarea.value }))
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
  const addEdgeBtn = el('button', { class: 'relay-btn small', disabled: briefLocked }, '+ Add Edge Case')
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
    commitContractEdit((c) => ({ ...c, testCommand: testCmdInput.value.trim() }))
  }
  const runTestsBtn = el(
    'button',
    { class: 'relay-btn', disabled: readOnly || isBusy },
    'Run Tests'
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
    placeholder: '{"verdict":"FAIL","summary":"...","evidence":"...","counterexample":{"input":"...","expected":"...","actual":"...","fileHint":"..."}}'
  })
  pasteArea.value = state.pasteVerdictText
  pasteArea.oninput = () => {
    state.pasteVerdictText = pasteArea.value
  }
  const applyPasteBtn = el('button', { class: 'relay-btn small primary' }, 'Apply Verdict JSON')
  applyPasteBtn.onclick = () =>
    void runWorkerAction('relay.captureVerdict', { rawText: state.pasteVerdictText })

  const cx = contract.review.counterexample
  const counterexampleNode = cx
    ? el(
        'div',
        { class: 'relay-banner warning' },
        el('strong', {}, 'Structured Counterexample'),
        el(
          'div',
          { class: 'relay-kv', style: 'margin-top: 6px;' },
          el('span', { class: 'relay-kv-key' }, 'Input'),
          el('span', { class: 'relay-mono' }, cx.input || '-'),
          el('span', { class: 'relay-kv-key' }, 'Expected'),
          el('span', {}, cx.expected || '-'),
          el('span', { class: 'relay-kv-key' }, 'Actual'),
          el('span', {}, cx.actual || '-'),
          el('span', { class: 'relay-kv-key' }, 'File Hint'),
          el('span', { class: 'relay-mono' }, cx.fileHint || '-'),
          el('span', { class: 'relay-kv-key' }, 'Converted to Test'),
          el('span', {}, cx.convertedToTest ? 'Yes' : 'No')
        )
      )
    : null

  const matchesActivePluginContract = state.pluginState?.activeContract?.id === contract.id
  const scopeDrift = matchesActivePluginContract ? state.pluginState?.scopeDrift ?? [] : []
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
      ? (matchesActivePluginContract && state.pluginState?.suggestedCommitMessage) ||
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
    counterexampleNode,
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
  // Assemble document view
  const children: HTMLElement[] = [
    el(
      'div',
      { class: 'relay-card' },
      el(
        'div',
        { class: 'relay-header' },
        el('div', { style: 'flex: 1 1 320px;' }, titleInput),
        el(
          'div',
          { class: 'relay-meta' },
          el('span', { class: 'relay-badge accent' }, `id: ${contract.id}`),
          maxFixSelect,
          autoReviewToggle
        )
      ),
      stepper,
      el(
        'div',
        { class: 'relay-actions' },
        planningPending ? null : runImplBtn,
        contract.phase === 'plan' && planningRequired ? null : runReviewBtn,
        contract.phase === 'plan' && planningRequired ? null : fixBtn,
        contract.phase === 'plan' && planningRequired ? null : acceptBtn,
        contract.phase === 'plan' && planningRequired ? null : replanBtn,
        contract.phase === 'plan' && planningRequired ? null : resumeBtn,
        cancelBtn,
        startFresh
      ),
      newTemplateDraft && !state.pluginState?.contracts.some((entry) => entry.id === contract.id)
        ? el('div', { class: 'relay-meta' }, 'Save this new contract in Orca before running an action.') : null,
      !planningPending && !validation.ok ? el('div', { class: 'relay-banner warning' }, validation.errors.join(' ')) : null,
      state.statusMessage ? el('div', { class: 'relay-banner' }, state.statusMessage) : null,
      actionError && actionError !== progress?.error ? el('div', { class: 'relay-banner error' }, actionError) : null,
      !actionError && hasCounterexample && !canFixMore
        ? el('div', { class: 'relay-banner warning' }, `Fix limit reached (${contract.fixRound}/${contract.maxFixRounds}).`)
        : null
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
      { class: 'relay-card' },
      el(
        'div',
        { class: 'relay-header' },
        el('strong', {}, 'Verification'),
        runTestsBtn
      ),
      el('div', { class: 'relay-list-row' }, testCmdInput),
      el('div', { class: 'relay-meta' }, `Last run: ${contract.lastTestStatus}`)
    ),
    reviewCard,
    el(
      'div',
      { class: 'relay-card' },
      el('strong', {}, 'Handoff Log'),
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
        newTemplateDraft = true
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
    if (backgroundRelayId && backgroundRelayId === state.contract?.id && !nextState.busy) {
      state.statusMessage = nextState.lastNotice
      state.errorMessage = nextState.lastError
      backgroundRelayId = null
    }
    if (!isEditingActiveField()) {
      render()
    }
  })

  // The worker already saved `.relay.md` via `persistContractToDisk`; update our in-memory UI
  // without calling `docSession.change()`, which would falsely mark the tab as dirty/unsaved.
  // Orca's file watcher delivers the canonical disk buffer via `docSession.onReplace`.
  window.orca.plugin.on('relay.contractUpdated', (payload) => {
    if (
      state.contract &&
      payload.relayId === state.contract.id &&
      docSession &&
      !docSession.readOnly &&
      payload.rawMarkdown !== state.rawText
    ) {
      applyRawDocument(payload.rawMarkdown)
      if (!isEditingActiveField()) {
        render()
      }
    }
  })

  await refreshPluginState()
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && window.orca?.document) {
  void startEditor()
}
