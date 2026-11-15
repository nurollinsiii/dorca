import type { EditorSession } from 'orca/frame'
import type { HarnessInfo, ModelOption } from '../harnesses'
import type { RelayCommandResult, RelayPluginState } from '../protocol'
import {
  buildSuggestedCommitMessage,
  initializeRelayFromMarkdown,
  isRelayContractMarkdown,
  mergeRelayDocuments,
  parseRelayMarkdown,
  serializeRelayMarkdown,
  validateContractForImplement,
  type RelayContract,
  type RelayPhase
} from '../relay-format'
import {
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
    state.pluginState = await callWorker<RelayPluginState>('relay.getState')
  } catch {
    // Worker may still be starting or unavailable in offline tests
  }
  render()
}

async function runWorkerAction(
  method:
    | 'relay.runTests'
    | 'relay.runImplement'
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
    if (docSession && !docSession.readOnly) {
      await docSession.flush()
    }
    const res = await callWorker<RelayCommandResult>(method, {
      relayId: state.contract.id,
      relativePath:
        state.pluginState?.activeContract?.id === state.contract.id
          ? state.pluginState.activeRelativePath ?? undefined
          : undefined,
      contract: state.contract,
      rawMarkdown: state.rawText,
      ...extraPayload
    })

    state.pluginState = res.state
    if (res.updatedMarkdown && docSession && !docSession.readOnly && res.updatedMarkdown !== state.rawText) {
      applyRawDocument(res.updatedMarkdown)
      docSession.change(res.updatedMarkdown)
    }
    if (res.ok) {
      state.statusMessage = res.message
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

function buildRoleCard(role: 'implementer' | 'reviewer', contract: RelayContract): HTMLElement {
  const isImpl = role === 'implementer'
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

  const harnessSelect = el('select', { class: 'relay-select', disabled: docSession?.readOnly })
  for (const h of harnesses) {
    const label = h.installed ? `${h.label} (installed)` : `${h.label} (not found)`
    const opt = el('option', { value: h.id }, label)
    if (h.id === cfg.harness) opt.selected = true
    harnessSelect.append(opt)
  }
  harnessSelect.onchange = async () => {
    const nextHarness = harnessSelect.value as HarnessId
    commitContractEdit((c) => ({
      ...c,
      [role]: { ...c[role], harness: nextHarness }
    }))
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

  const discoveredModels: ModelOption[] = state.pluginState?.modelsByHarness[cfg.harness] ?? []
  const modelSelect = el('select', { class: 'relay-select', disabled: docSession?.readOnly })
  modelSelect.append(el('option', { value: '' }, 'Harness default'))
  let matchedModel = cfg.model === ''
  for (const m of discoveredModels) {
    const opt = el('option', { value: m.id }, `${m.label} (${m.id})`)
    if (m.id === cfg.model) {
      opt.selected = true
      matchedModel = true
    }
    modelSelect.append(opt)
  }
  if (!matchedModel && cfg.model) {
    const customOpt = el('option', { value: cfg.model }, `Custom: ${cfg.model}`)
    customOpt.selected = true
    modelSelect.append(customOpt)
  }
  modelSelect.onchange = () => {
    commitContractEdit((c) => {
      const reconciled = reconcileModelAndEffort({
        harness: c[role].harness,
        currentModel: c[role].model,
        currentEffort: c[role].effort,
        nextModel: modelSelect.value,
        availableModelIds: discoveredModels.map((m) => m.id)
      })
      return {
        ...c,
        [role]: { ...c[role], model: reconciled.model, effort: reconciled.effort }
      }
    })
  }

  const customModelInput = el('input', {
    class: 'relay-input relay-mono',
    type: 'text',
    value: cfg.model,
    placeholder: 'Or type any model slug...',
    disabled: docSession?.readOnly
  })
  customModelInput.onchange = () => {
    commitContractEdit((c) => {
      const reconciled = reconcileModelAndEffort({
        harness: c[role].harness,
        currentModel: c[role].model,
        currentEffort: c[role].effort,
        nextModel: customModelInput.value.trim(),
        availableModelIds: discoveredModels.map((m) => m.id)
      })
      return {
        ...c,
        [role]: { ...c[role], model: reconciled.model, effort: reconciled.effort }
      }
    })
  }

  const effortSelect = el('select', { class: 'relay-select', disabled: docSession?.readOnly })
  for (const lvl of ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as EffortLevel[]) {
    const opt = el('option', { value: lvl }, lvl === 'default' ? 'Harness Default' : lvl)
    if (lvl === cfg.effort) opt.selected = true
    effortSelect.append(opt)
  }
  effortSelect.onchange = () => {
    commitContractEdit((c) => {
      const reconciled = reconcileModelAndEffort({
        harness: c[role].harness,
        currentModel: c[role].model,
        currentEffort: c[role].effort,
        nextEffort: effortSelect.value as EffortLevel,
        availableModelIds: discoveredModels.map((m) => m.id)
      })
      return {
        ...c,
        [role]: { ...c[role], model: reconciled.model, effort: reconciled.effort }
      }
    })
  }

  const modeSelect = el('select', { class: 'relay-select', disabled: docSession?.readOnly })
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
    el('div', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Model'), modelSelect),
    el(
      'div',
      { class: 'relay-field' },
      el('span', { class: 'relay-label' }, 'Custom Model Slug'),
      customModelInput
    ),
    el(
      'div',
      { class: 'relay-grid-2' },
      el('div', { class: 'relay-field' }, el('span', { class: 'relay-label' }, 'Effort'), effortSelect),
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
        'Switch back to Source view to edit it as normal Markdown, or initialize it as an Agent Relay contract.'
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
  const validation = validateContractForImplement(contract)
  const canFixMore = contract.fixRound < contract.maxFixRounds
  const hasCounterexample = contract.review.verdict === 'FAIL' && Boolean(contract.review.counterexample)

  // Title input
  const titleInput = el('input', {
    class: 'relay-title-input',
    type: 'text',
    value: contract.title,
    disabled: readOnly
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
      disabled: readOnly || isBusy || !validation.ok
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

  const replanBtn = el(
    'button',
    { class: 'relay-btn', disabled: readOnly || isBusy },
    'Replan'
  )
  replanBtn.onclick = () => void runWorkerAction('relay.gateDecision', { decision: 'replan' })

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
    const label = p.id === 'fix' ? `4. Fix (${contract.fixRound}/${contract.maxFixRounds})` : p.label
    stepper.append(el('span', { class: cls }, label))
  })

  // Goal
  const goalTextarea = el('textarea', {
    class: 'relay-textarea',
    disabled: readOnly
  })
  goalTextarea.value = contract.goal
  goalTextarea.onchange = () => {
    commitContractEdit((c) => ({ ...c, goal: goalTextarea.value }))
  }

  // Scope list
  const scopeList = el('div', { class: 'relay-list' })
  contract.scope.forEach((item, idx) => {
    const inp = el('input', { class: 'relay-input', type: 'text', value: item, disabled: readOnly })
    inp.onchange = () => {
      commitContractEdit((c) => {
        const next = [...c.scope]
        next[idx] = inp.value
        return { ...c, scope: next }
      })
    }
    const delBtn = el('button', { class: 'relay-btn small', disabled: readOnly }, 'Remove')
    delBtn.onclick = () => {
      commitContractEdit((c) => ({
        ...c,
        scope: c.scope.filter((_, i) => i !== idx)
      }))
    }
    scopeList.append(el('div', { class: 'relay-list-row' }, inp, delBtn))
  })
  const addScopeBtn = el('button', { class: 'relay-btn small', disabled: readOnly }, '+ Add Scope Item')
  addScopeBtn.onclick = () => {
    commitContractEdit((c) => ({ ...c, scope: [...c.scope, 'New scope item'] }))
  }

  // Edge cases list
  const edgeList = el('div', { class: 'relay-list' })
  contract.edgeCases.forEach((edge, idx) => {
    const cb = el('input', {
      type: 'checkbox',
      checked: edge.checked,
      disabled: readOnly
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
      disabled: readOnly
    })
    inp.onchange = () => {
      commitContractEdit((c) => {
        const next = [...c.edgeCases]
        next[idx] = { ...next[idx]!, text: inp.value }
        return { ...c, edgeCases: next }
      })
    }
    const delBtn = el('button', { class: 'relay-btn small', disabled: readOnly }, 'Remove')
    delBtn.onclick = () => {
      commitContractEdit((c) => ({
        ...c,
        edgeCases: c.edgeCases.filter((_, i) => i !== idx)
      }))
    }
    edgeList.append(el('div', { class: 'relay-list-row' }, cb, inp, delBtn))
  })
  const addEdgeBtn = el('button', { class: 'relay-btn small', disabled: readOnly }, '+ Add Edge Case')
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
    disabled: readOnly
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
        runImplBtn,
        runReviewBtn,
        fixBtn,
        acceptBtn,
        replanBtn,
        resumeBtn,
        cancelBtn
      ),
      !validation.ok ? el('div', { class: 'relay-banner warning' }, validation.errors.join(' ')) : null,
      state.statusMessage ? el('div', { class: 'relay-banner' }, state.statusMessage) : null,
      state.errorMessage ? el('div', { class: 'relay-banner error' }, state.errorMessage) : null
    ),
    el(
      'div',
      { class: 'relay-grid-2' },
      buildRoleCard('implementer', contract),
      buildRoleCard('reviewer', contract)
    ),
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
      (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')
    )
  }

  window.orca.plugin.on('relay.stateChanged', (nextState) => {
    state.pluginState = nextState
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
