import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildTurnPromptFileContent, REVIEW_VERDICT_MARKER_END, REVIEW_VERDICT_MARKER_START } from './harnesses'
import { editorActionDocument } from './editor/action-document'
import { DEFAULT_PLANNING, PLANNING_DEFAULTS_KEY, applyPlanningPreset, getPlanningSteps, parsePlanningConfig, parsePlanningOutput, planningConfigFields, type PlanningConfig } from './planning'
import { createDefaultRelayContract, isNewRelayTemplate, parseRelayMarkdown, serializeRelayMarkdown } from './relay-format'
import * as workerModule from './worker'
import { detectDefaultTestCommand, executeHeadlessCommand, setExecRunnerForTests, setOrcaCliRunnerForTests, setTestRunnerForTests } from './worker'

test('a headless process receives EOF when its prompt is provided in argv', async () => {
  const script = "process.stdin.on('end', () => process.stdout.write(process.argv[1])); process.stdin.resume()"
  const result = await executeHeadlessCommand(process.execPath, ['-e', script, 'Read the turn file.'], tmpdir(), 5000)
  assert.equal(result.exitCode, 0, result.stderr)
  assert.equal(result.stdout, 'Read the turn file.')
})

function createWorkspaceHost(wsPath: string, settings: Record<string, string | boolean> = {}, terminalRows?: string[]) {
  return mockHost({
    settings,
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-test-1',
        branch: 'feat/relay-mvp',
        displayName: 'demo-repo',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-test-1',
            kind: 'worktree',
            name: 'demo-repo',
            project: 'demo-repo',
            projectId: 'proj-1',
            path: wsPath,
            branch: 'feat/relay-mvp',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'statusBar.update': { ok: true },
      'editor.open': { opened: true },
      'notifications.show': { delivered: true },
      'terminal.read': {
        lines: terminalRows ?? [
          'Running checks...',
          REVIEW_VERDICT_MARKER_START,
          JSON.stringify({
            verdict: 'PASS',
            summary: 'Regression test added and all checks pass.',
            evidence: '2/2 tests passing in npm test'
          }),
          REVIEW_VERDICT_MARKER_END
        ],
        truncated: false
      }
    }
  })
}

async function waitUntil(condition: () => boolean, message: string) {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    assert.ok(Date.now() < deadline, message)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

function writeHandoff(root: string, id: string) {
  const prefix = path.join(root, '.orca', 'relay', id)
  const turn = readFileSync(prefix + '.turn.md', 'utf8')
  const instruction = /As your last file edit, write exactly `([a-f0-9-]+)` to `([^`]+)`/.exec(turn)
  assert.ok(instruction)
  writeFileSync(path.join(root, instruction[2]!), instruction[1]! + '\n')
}

test('review after a worker restart waits for the current writer receipt and admits one reviewer', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dorca-writer-handoff-'))
  const relativePath = 'handoff.relay.md'
  const contract = createDefaultRelayContract({ id: 'handoff', goal: 'Handle an empty name',
    edgeCases: [{ text: 'Blank input', checked: false }], implementMode: 'interactive', reviewMode: 'interactive' })
  writeFileSync(path.join(root, relativePath), serializeRelayMarkdown(contract))
  const host = createWorkspaceHost(root, { defaultSequentialPlanning: false })
  let worker = await mountWorker(workerModule, { host })
  let launches = 0
  let tests = 0
  setOrcaCliRunnerForTests(async () => ({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term-' + ++launches } } }))
  setTestRunnerForTests(async () => { tests++; return { exitCode: 0, stdout: 'passed', stderr: '' } })
  setExecRunnerForTests(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
  try {
    const writer = await worker.request('relay.runImplement', { relativePath })
    assert.equal(writer.ok, true, writer.message)
    await worker.deactivate()
    worker = await mountWorker(workerModule, { host })
    const early = await worker.request('relay.runReview', { relativePath })
    assert.equal(early.ok, false)
    assert.equal(tests, 0)
    assert.equal(launches, 1)
    writeHandoff(root, contract.id)
    const fresh = await worker.request('relay.runReview', { relativePath })
    assert.equal(fresh.ok, true, fresh.message)
    assert.equal((await worker.request('relay.runReview', { relativePath })).ok, false)
    assert.equal((await worker.request('relay.runImplement', { relativePath })).ok, false)
    assert.equal(tests, 1)
    assert.equal(launches, 2)
  } finally {
    await worker.deactivate()
    setOrcaCliRunnerForTests(null)
    setTestRunnerForTests(null)
    setExecRunnerForTests(null)
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
})

test('a completed Codex reviewer automatically captures its wrapped verdict when the terminal finishes rendering', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-codex-verdict-'))
  const file = path.join(root, 'capture.relay.md')
  const contract = createDefaultRelayContract({
    id: 'capture', phase: 'implement', reviewMode: 'interactive',
    reviewer: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'high' }
  })
  writeFileSync(file, serializeRelayMarkdown(contract))
  const rows = ['› Review the turn file.', '• {', '  "verdict": "FAIL",']
  const host = createWorkspaceHost(root, {}, rows)
  const worker = await mountWorker(workerModule, { host })
  const terminalId = 'term-codex-review'
  setOrcaCliRunnerForTests(async () => ({ ok: true, result: { outcome: { kind: 'terminal', handle: terminalId } } }))
  setTestRunnerForTests(async () => ({ exitCode: 1, stdout: '1 test failed', stderr: '' }))
  setExecRunnerForTests(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
  const saved = () => parseRelayMarkdown(readFileSync(file, 'utf8')).contract!
  try {
    const result = await worker.request('relay.runReview', { relayId: contract.id })
    assert.equal(result.ok, true, result.message)
    const hook = await worker.hooks.fire('agent.launch.before', {
      agent: 'codex', workspaceId: 'ws-test-1', workspaceKind: 'worktree', terminalId,
      command: "codex '--approve-for-me' 'Read the turn file.'", env: {}
    })
    assert.equal(hook.kind, 'continue')
    if (hook.kind === 'continue') {
      assert.equal(hook.event.command.includes('--approve-for-me'), false)
      assert.match(hook.event.command, /--sandbox read-only -a never/)
    }
    const event = { workspaceId: 'ws-test-1', paneKey: 'review', terminalId, receivedAt: Date.now() }
    await worker.emit('agent.status.changed', { ...event, state: 'done' })
    await waitUntil(() => host.callsOf('terminal.read').length > 0, 'Reviewer completion should trigger capture')
    assert.equal(saved().review.verdict, 'PENDING')
    rows.push('  "summary": "Coverage can appear complete', '  during an outage.",',
      '  "evidence": "Regression test failed.",',
      '  "counterexample": {"input":"one checkpoint","expected":"partial","actual":"complete","fileHint":"usage.py:12"}',
      '  }', '› Ask Codex to do anything')
    await waitUntil(() => saved().review.verdict === 'FAIL', 'A completed verdict should be saved automatically')
    assert.equal(saved().review.summary, 'Coverage can appear complete during an outage.')
    assert.equal(saved().review.counterexample?.fileHint, 'usage.py:12')
    await worker.emit('agent.status.changed', { ...event, state: 'done' })
    const again = await worker.request('relay.captureVerdict', { relayId: contract.id })
    assert.equal(again.ok, true, again.message)
    assert.equal(saved().handoffLog.filter(entry => entry.includes('[review] Verdict FAIL')).length, 1)
  } finally {
    setOrcaCliRunnerForTests(null)
    setTestRunnerForTests(null)
    setExecRunnerForTests(null)
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('startup and workspace notifications acknowledge before discovery, and terminal renames share one scan', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-workspace-events-'))
  const host = createWorkspaceHost(root)
  const worker = await mountWorker(workerModule, { host })
  try {
    // Orca reads the current context once when a workspace.changed handler subscribes.
    assert.equal(host.callsOf('workspace.list').length, 0)
    const context = { workspaceId: 'ws-test-1', displayName: 'demo-repo', branch: 'feat/relay-mvp', terminals: [] }
    await Promise.all(Array.from({ length: 128 }, (_, i) => worker.emit('workspace.changed', {
      context: { ...context, terminals: [{ id: 'term-1', title: String(i) }] }
    })))
    assert.equal(host.callsOf('workspace.list').length, 0)
    await waitUntil(() => worker.posts.some(p => p.event === 'relay.stateChanged'), 'Initial workspace should be published')
    assert.equal(host.callsOf('workspace.list').length, 1)
    host.respond('workspace.readContext', null)
    await worker.emit('workspace.changed', { context: null })
    await waitUntil(() => worker.posts.some(p => p.event === 'relay.stateChanged' &&
      (p.payload as { workspaceId: string | null }).workspaceId === null), 'Leaving the workspace should clear the view')
    assert.equal(host.callsOf('workspace.list').length, 1)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('fix review runs the approved focused command and the gate requires a successful full run on this contract', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-focused-suite-'))
  const rel = 'suite.relay.md'
  const contract = createDefaultRelayContract({
    id: 'suite', phase: 'fix', fixRound: 1, testCommand: 'pytest', focusedTestCommand: 'pytest tests/test_usage.py',
    reviewMode: 'interactive', reviewer: { harness: 'codex', model: '', effort: 'default' }
  })
  writeFileSync(path.join(root, rel), serializeRelayMarkdown(contract))
  const worker = await mountWorker(workerModule, { host: createWorkspaceHost(root) })
  const seen: string[] = []
  let exitCode = 0
  setTestRunnerForTests(async (_root, cmd, policy) => {
    assert.equal(cmd, policy.command)
    seen.push(cmd)
    return { exitCode, stdout: exitCode ? 'FAILED tests/foo.py::test_x - assertion' : 'passed', stderr: '' }
  })
  setOrcaCliRunnerForTests(async () => ({ ok: true, result: { outcome: { kind: 'terminal', handle: 'term-suite' } } }))
  setExecRunnerForTests(async () => ({ exitCode: 0, stdout: '', stderr: '' }))
  try {
    const owner = { workspaceId: 'ws-test-1', workspacePath: root, relativePath: rel, relayId: contract.id }
    const approval = { ...owner, mode: 'docker' as const, command: contract.testCommand }
    const changed = await worker.request('relay.approveVerification', { ...approval, focusedCommand: 'pytest tests/other.py' })
    assert.equal(changed.ok, false)
    const ok = await worker.request('relay.approveVerification', { ...approval, focusedCommand: contract.focusedTestCommand! })
    assert.equal(ok.ok, true, ok.message)
    const checked = await worker.request('relay.runReview', owner)
    assert.equal(checked.ok, true, checked.message)
    assert.deepEqual(seen, [contract.focusedTestCommand])
    assert.equal(checked.state.lastTestRun?.kind, 'focused')
    const capture = await worker.request('relay.captureVerdict', { ...owner, rawText: '{"verdict":"PASS","summary":"fixed","evidence":"reviewed"}' })
    assert.equal(capture.ok, true, capture.message)
    const gate = () => worker.request('relay.gateDecision', { ...owner, decision: 'accept' })
    assert.equal((await gate()).ok, false, 'Focused pass does not satisfy full suite')
    exitCode = 1
    assert.equal((await worker.request('relay.runTests', owner)).ok, false)
    assert.equal((await gate()).ok, false, 'Full suite must pass')
    exitCode = 0
    const full = await worker.request('relay.runTests', owner)
    assert.equal(full.state.lastTestRun?.kind, 'full')
    assert.deepEqual(seen, ['pytest tests/test_usage.py', 'pytest', 'pytest'])
    const acceptance = await gate()
    assert.equal(acceptance.ok, true, acceptance.message)
  } finally {
    setTestRunnerForTests(null)
    setOrcaCliRunnerForTests(null)
    setExecRunnerForTests(null)
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('verification approval binds the exact saved command and selected workspace', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dorca-verification-'))
  const relativePath = 'verify.relay.md'
  const contract = createDefaultRelayContract({ id: 'verify', testCommand: 'node fixture.cjs' })
  writeFileSync(path.join(root, relativePath), serializeRelayMarkdown(contract))
  const worker = await mountWorker(workerModule, { host: createWorkspaceHost(root, { approvedTestCommand: 'npm test' }) })
  try {
    const state = await worker.request('relay.getState')
    assert.deepEqual(state.verificationApproval, { mode: 'docker', command: 'npm test', source: 'settings' })
    const input = {
      workspaceId: state.workspaceId!, workspacePath: state.workspacePath!, relativePath,
      relayId: contract.id, command: contract.testCommand, mode: 'local' as const
    }
    assert.equal((await worker.request('relay.approveVerification', { ...input, workspacePath: path.dirname(root) })).ok, false)
    assert.equal((await worker.request('relay.approveVerification', { ...input, command: 'node other.cjs' })).ok, false)
    const approved = await worker.request('relay.approveVerification', input)
    assert.equal(approved.ok, true, approved.message)
    assert.deepEqual(approved.state.verificationApproval, {
      mode: 'local', command: 'node fixture.cjs', source: 'workspace'
    })
    const isolated = await worker.request('relay.approveVerification', { ...input, mode: 'docker' })
    assert.equal(isolated.ok, true, isolated.message)
    assert.equal(isolated.state.verificationApproval?.mode, 'docker')
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('background verification acknowledges before pytest exits and preserves a concurrent contract edit', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dorca-long-verify-'))
  const file = path.join(root, 'task.relay.md')
  const contract = createDefaultRelayContract({ id: 'long-verify', testCommand: 'pytest' })
  writeFileSync(file, serializeRelayMarkdown(contract))
  const host = createWorkspaceHost(root, { testTimeoutMinutes: '15', approvedTestCommand: 'pytest' })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const worker = await mountWorker(workerModule, { host })
  try {
    setTestRunnerForTests(async (_root, _command, policy) => {
      assert.equal(policy.testTimeoutMinutes, 15)
      await pending
      return { exitCode: 0, stdout: 'Completed', stderr: '' }
    })
    const started = await worker.request('relay.runTests', { relativePath: 'task.relay.md', background: true })
    assert.equal(started.ok, true)
    assert.deepEqual(started.state.operation, { kind: 'verify', state: 'running' })
    const edited = serializeRelayMarkdown({ ...contract, title: 'Edited during verification' })
    writeFileSync(file, edited)
    finish()
    await waitUntil(() => worker.posts.some(p => p.event === 'relay.stateChanged' &&
      (p.payload as { operation?: { state: string } }).operation?.state === 'failed'), 'The conflicting write should be reported')
    assert.equal(readFileSync(file, 'utf8'), edited)
  } finally {
    finish()
    setTestRunnerForTests(null)
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})

test('sequential planning resumes after a failed turn, refines the plan and gates implementation on approval', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'agent-relay-planning-'))
  const host = createWorkspaceHost(wsDir)
  const previousPath = process.env.PATH
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    const binDir = path.join(wsDir, 'bin')
    mkdirSync(binDir)
    for (const name of ['claude', 'agy', 'codex']) {
      const filename = process.platform === 'win32' ? `${name}.cmd` : name
      writeFileSync(path.join(binDir, filename),
        process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    }
    process.env.PATH = [binDir, previousPath].filter(Boolean).join(path.delimiter)

    const contract = createDefaultRelayContract({
      id: 'planning-demo',
      title: 'Plan the parser change',
      goal: 'Preserve the value of escaped quotes.',
      implementer: { harness: 'codex', model: '', effort: 'high' },
      implementMode: 'headless'
    })
    const relativePath = 'planning-demo.relay.md'
    const relayFile = path.join(wsDir, relativePath)
    const originalMarkdown = serializeRelayMarkdown(contract)
    writeFileSync(relayFile, originalMarkdown)
    const diskInput = { relayId: contract.id, relativePath }
    // The custom editor sends its current buffer before Orca saves it to disk.
    const input = { ...diskInput, contract: { ...contract, planning: parsePlanningConfig({}) } }
    const providers: string[] = []
    const notesReceived: string[] = []
    const legacyQuestion = 'Should existing backslash escapes stay intact?'
    const choiceQuestion = {
      question: 'What should the parser do with an unknown escape? ' + 'Consider existing quoted input. '.repeat(14) + 'Which rule should take precedence?',
      options: [
        { label: 'Preserve it', explanation: 'Existing files rely on round trips.' },
        { label: 'Reject it', explanation: 'Report unsupported escapes immediately.' }
      ]
    }
    const writtenAnswer = 'Keep the original input. '.repeat(180) + 'Preserve original escapes.'
    let failedOnce = false
    let implementationCalls = 0
    setExecRunnerForTests(async (command, args) => {
      const provider = path.basename(command).replace(/\.cmd$/, '')
      const turnFile = args.find((arg) => arg.startsWith('Read '))!.split(' ')[1]!
      const prompt = readFileSync(path.join(wsDir, turnFile), 'utf8')
      if (turnFile.endsWith('planning-demo.turn.md')) {
        implementationCalls += 1
        assert.match(prompt, /Human-approved implementation plan/)
        assert.match(prompt, /Synthesis with verification/)
        assert.match(prompt, /### Repository references\n- test\/parser\.test\.mjs/)
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      providers.push(provider)
      notesReceived.push(prompt)
      assert.match(prompt, /Do not make changes/)
      assert.match(prompt, /Favor the smallest safe change that achieves the whole goal/)
      assert.equal(readFileSync(relayFile, 'utf8'), originalMarkdown)
      if (provider === 'claude') {
        assert.ok(args.includes('plan') && args.includes('Read,Grep,Glob') && args.includes('xhigh'))
      } else if (provider === 'agy') {
        assert.ok(args.includes('plan') && args.includes('--sandbox') && args.includes('gemini-4-neon-high'))
        if (!failedOnce) {
          failedOnce = true
          return { exitCode: 1, stdout: '', stderr: 'Provider rate limit' }
        }
      } else {
        assert.ok(args.includes('read-only') && args.includes('model_reasoning_effort=max') &&
          args.includes('--output-schema'))
        assert.match(prompt, /Current behavior, Smallest safe change, and Verification/)
        assert.match(prompt, /### Repository references\n- src\/parser\.mjs:parseValue/)
      }
      const reply = JSON.stringify(provider === 'codex' ? {
        notes: '## Synthesis with verification\n\nRun parser tests.',
        assessment: 'not_applicable',
        evidence: ['test/parser.test.mjs'],
        scope: ['src/parser.mjs', 'test/parser.test.mjs'],
        edgeCases: ['Escaped quotes followed by a comma.'],
        testCommand: 'node --test test/parser.test.mjs',
        openQuestions: prompt.includes('Include a test for a trailing comma.') ? [] : ['Should trailing commas be supported?']
      } : {
        notes: `Finding from turn ${providers.length}`,
        assessment: provider === 'agy' ? 'agree' : 'not_applicable',
        evidence: provider === 'agy' ? ['src/parser.mjs:parseValue'] : [],
        scope: [], edgeCases: [], testCommand: '',
        openQuestions: providers.length === 1 ? [legacyQuestion, choiceQuestion] : []
      })
      const stdout = provider === 'codex'
        ? ['{"type":"thread.started"}', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }),
          '{"type":"turn.completed"}'].join('\n')
        : provider === 'claude' ? JSON.stringify({ structured_output: JSON.parse(reply) })
          : JSON.stringify({ response: reply })
      return { exitCode: 0, stdout, stderr: '' }
    })

    worker = await mountWorker(workerModule, { host })
    assert.match((await worker.request('relay.runImplement', input)).message, /approve the proposed plan/i)
    const awaitingAnswer = await worker.request('relay.runPlanning', input)
    assert.equal(awaitingAnswer.ok, true)
    assert.equal(awaitingAnswer.state.planningProgress?.status, 'clarification')
    assert.deepEqual(awaitingAnswer.state.planningProgress?.clarificationQuestions, [legacyQuestion, choiceQuestion])
    assert.equal(awaitingAnswer.state.planningProgress?.contributions[0]?.activity, 'Tracing current behavior and drafting the plan')
    assert.deepEqual(providers, ['claude'])
    assert.match((await worker.request('relay.runPlanning', input)).message, /Answer the draft questions/)
    const answers = [
      { question: legacyQuestion, answer: writtenAnswer },
      { question: choiceQuestion.question, answer: 'Preserve it — Existing files rely on round trips.' }
    ]
    for (const invalid of [answers.slice(0, 1), [...answers].reverse(), [answers[0], { question: choiceQuestion.question, answer: ' ' }]]) {
      assert.equal((await worker.request('relay.runPlanning', { ...input, answers: invalid })).ok, false)
    }
    assert.deepEqual(providers, ['claude'])
    const paused = await worker.request('relay.runPlanning', { ...input, answers })
    assert.equal(paused.ok, false)
    assert.match(paused.message, /Planning turn 2.*Provider rate limit/)
    assert.equal(paused.state.planningProgress?.contributions.length, 1)
    await worker.deactivate()

    worker = await mountWorker(workerModule, { host })
    const restored = await worker.request('relay.getState')
    assert.equal(restored.planningProgress?.status, 'paused')
    assert.match(restored.planningProgress?.error ?? '', /rate limit/)
    assert.equal((await worker.request('relay.runImplement', diskInput)).ok, false)
    const resumed = await worker.request('relay.runPlanning', input)
    assert.equal(resumed.ok, true)
    assert.equal(resumed.state.planningProgress?.status, 'ready')
    assert.equal(resumed.state.planningProgress?.contributions.at(-1)?.activity, 'Preparing the final plan for approval')
    assert.deepEqual(providers, ['claude', 'agy', 'agy', 'codex'])
    assert.match(notesReceived[2]!, /Finding from turn 1/)
    assert.ok(notesReceived[2]!.includes(writtenAnswer))
    assert.ok(notesReceived[2]!.includes(choiceQuestion.question))
    assert.ok(notesReceived[2]!.includes(answers[1]!.answer))
    const initialToken = resumed.state.planningProgress?.proposalToken
    assert.ok(initialToken)
    assert.match((await worker.request('relay.approvePlan', {
      ...input, proposalToken: initialToken
    })).message, /Answer the open questions/)
    assert.equal(implementationCalls, 0)

    const finalAnswers = [{ question: 'Should trailing commas be supported?', answer: 'Include a test for a trailing comma.' }]
    assert.equal((await worker.request('relay.runPlanning', { ...input, proposalToken: 'stale', answers: finalAnswers })).ok, false)
    const refined = await worker.request('relay.runPlanning', { ...input, proposalToken: initialToken, answers: finalAnswers })
    assert.equal(refined.ok, true)
    assert.equal(refined.state.planningProgress?.contributions.length, 6)
    assert.match(notesReceived.at(-1)!, /Include a test for a trailing comma/)
    assert.match(notesReceived.at(-1)!, /Preserve original escapes/)
    assert.match(notesReceived.at(-1)!, /Finding from turn 1/)

    const stale = { ...input, contract: { ...input.contract, goal: 'Change the goal.' } }
    assert.equal((await worker.request('relay.approvePlan', stale)).ok, false)
    const proposedFields = ['scope', 'edgeCases', 'testCommand'] as const
    assert.match((await worker.request('relay.approvePlan', {
      ...input, proposalToken: initialToken, proposedFields: [...proposedFields]
    })).message, /Review the current proposed plan/)
    const approved = await worker.request('relay.approvePlan', {
      ...input,
      proposalToken: refined.state.planningProgress?.proposalToken,
      proposedFields: [...proposedFields]
    })
    assert.equal(approved.ok, true)
    assert.equal(approved.state.planningProgress?.status, 'approved')
    const saved = parseRelayMarkdown(readFileSync(relayFile, 'utf8')).contract!
    assert.equal(saved.phase, 'plan')
    assert.equal(saved.approvedPlan?.text,
      '## Synthesis with verification\n\nRun parser tests.\n\n### Repository references\n- test/parser.test.mjs')
    assert.deepEqual(saved.scope, ['src/parser.mjs', 'test/parser.test.mjs'])
    assert.deepEqual(saved.edgeCases, [{ text: 'Escaped quotes followed by a comma.', checked: false }])
    assert.equal(saved.testCommand, 'node --test test/parser.test.mjs')
    assert.equal(implementationCalls, 0)
    assert.equal((await worker.request('relay.runImplement', { ...stale, contract: { ...saved, goal: stale.contract.goal } })).ok, false)
    assert.equal((await worker.request('relay.runImplement', diskInput)).ok, true)
    assert.equal(implementationCalls, 1)
  } finally {
    await worker?.deactivate()
    process.env.PATH = previousPath
    setExecRunnerForTests(null)
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('planning preserves a long plain question and flags invalid answer choices', () => {
  const question = 'Which behavior should apply? ' + 'Repeated context. '.repeat(25) + 'Include the final choice?'
  const reply = { notes: 'Draft', scope: [], edgeCases: [], testCommand: '', openQuestions: [question] }
  assert.deepEqual(parsePlanningOutput(JSON.stringify(reply))?.proposal?.openQuestions, [question])
  const invalid = { ...reply, openQuestions: [{ question, options: [{ label: 'A' }, { label: 'B' }] }] }
  assert.throws(() => parsePlanningOutput(JSON.stringify({ response: JSON.stringify(invalid) })), /planning choice is incomplete/)
})

test('a proposal preserves its full scope, edge cases and supporting references', () => {
  const scope = Array.from({ length: 26 }, (_, index) => `src/report-${index}.ts`)
  const edgeCases = ['Check each timing boundary. '.repeat(18).trim() + ' Include the final event.']
  const result = parsePlanningOutput(JSON.stringify({
    notes: 'Implement the report.', scope, edgeCases, evidence: scope, testCommand: 'npm test', openQuestions: []
  }))
  assert.deepEqual(result?.proposal?.scope, scope)
  assert.deepEqual(result?.proposal?.edgeCases, edgeCases)
  assert.ok(result?.notes.endsWith('- src/report-25.ts'))
})

test('large relay actions use the saved file, preserve small unsaved edits, and reject stale drafts', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'dorca-large-editor-'))
  const relativePath = 'large.relay.md'
  const fullPath = path.join(wsDir, relativePath)
  const saved = createDefaultRelayContract({ goal: 'Check a large report.', edgeCases: [],
    extraSections: [{ heading: 'Evidence', body: '界'.repeat(24_000) }] })
  const args = { relativePath, relayId: saved.id }
  const raw = serializeRelayMarkdown(saved)
  writeFileSync(fullPath, raw.replace(/\n/g, '\r\n'))
  const worker = await mountWorker(workerModule, { host: createWorkspaceHost(wsDir) })
  try {
    const compact = await editorActionDocument(raw, saved, args)
    assert.ok(compact.editorDocument && !compact.editorDocument.edit)
    assert.ok(JSON.stringify(compact).length < 200)
    assert.match((await worker.request('relay.runImplement', { ...args, ...compact })).message, /Edge Case/)
    const draft = await editorActionDocument(serializeRelayMarkdown({ ...saved, goal: ' ' }), saved, args)
    assert.ok(draft.editorDocument?.edit)
    assert.match((await worker.request('relay.runImplement', { ...args, ...draft })).message, /Goal must/)
    writeFileSync(fullPath, raw.replace('Check a large report.', 'An external change to the current goal.'))
    assert.match((await worker.request('relay.runImplement', { ...args, ...draft })).message, /editor and saved relay differ/)
  } finally {
    await worker.deactivate()
    await rm(wsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
})

test('planning uses only enabled agents in the initial run and refinements', async () => {
  const team = applyPlanningPreset(DEFAULT_PLANNING, 'team')
  assert.deepEqual(getPlanningSteps(DEFAULT_PLANNING).map(({ slot }) => slot), ['drafter'])
  assert.deepEqual(getPlanningSteps(team).map(({ slot }) => slot),
    ['drafter', 'critic', 'drafter', 'synthesizer'])
  assert.deepEqual(getPlanningSteps(team, false, true).map(({ slot }) => slot),
    ['drafter', 'critic', 'synthesizer'])
  const deep = applyPlanningPreset(team, 'deep')
  assert.equal(getPlanningSteps(deep).length, 8)
  assert.deepEqual(applyPlanningPreset(deep, 'small'), DEFAULT_PLANNING)
  const withoutCritic: PlanningConfig = {
    ...team, critic: { ...team.critic, disabled: true }
  }
  const withoutSynthesizer: PlanningConfig = {
    ...team, synthesizer: { ...team.synthesizer, disabled: true }
  }
  for (const refinement of [false, true]) {
    assert.deepEqual(getPlanningSteps(withoutCritic, refinement).map(({ slot }) => slot), ['drafter', 'synthesizer'])
    assert.deepEqual(getPlanningSteps(withoutSynthesizer, refinement).map(({ slot }) => slot), ['drafter', 'critic', 'drafter'])
  }
  const wsDir = mkdtempSync(path.join(tmpdir(), 'agent-relay-solo-planner-'))
  const previousPath = process.env.PATH
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    const bin = process.platform === 'win32' ? 'claude.cmd' : 'claude'
    writeFileSync(path.join(wsDir, bin), '', { mode: 0o755 })
    process.env.PATH = [wsDir, previousPath].filter(Boolean).join(path.delimiter)
    const planning = { ...withoutCritic, synthesizer: withoutSynthesizer.synthesizer }
    const contract = createDefaultRelayContract({ id: 'solo', goal: 'Plan a small documentation fix.', planning })
    const relativePath = 'solo.relay.md'
    const fullPath = path.join(wsDir, relativePath)
    writeFileSync(fullPath, serializeRelayMarkdown(contract))
    const prompts: string[] = []
    const longPlan = 'Final documentation plan.\n' + 'Current behavior.\n'.repeat(500) +
      '## Ordered implementation steps\nFinal verification step.'
    setExecRunnerForTests(async (command, args) => {
      if (command === 'git') {
        const stdout = args[0] === 'status' ? ' M docs/parser.md\n' : '+Example change to the parser documentation\n'
        return { exitCode: 0, stdout, stderr: '' }
      }
      assert.equal(path.basename(command), bin)
      const turnFile = args.find((arg) => arg.startsWith('Read '))!.split(' ')[1]!
      prompts.push(readFileSync(path.join(wsDir, turnFile), 'utf8'))
      return { exitCode: 0, stdout: JSON.stringify({ notes: longPlan }), stderr: '' }
    })
    worker = await mountWorker(workerModule, { host: createWorkspaceHost(wsDir) })
    const input = { relayId: contract.id, relativePath }
    const run = await worker.request('relay.runPlanning', input)
    assert.equal(run.ok, true)
    assert.equal(run.state.planningProgress?.totalTurns, 1)
    assert.equal(run.state.planningProgress?.status, 'ready')
    const revised = await worker.request('relay.runPlanning', { ...input, feedback: 'Cover existing examples.' })
    assert.equal(revised.ok, true)
    assert.equal(revised.state.planningProgress?.totalTurns, 2)
    assert.equal(prompts.length, 2)
    assert.match(prompts[0]!, /Synthesize the final implementation plan/)
    assert.match(prompts[0]!, /one independently verifiable deliverable/)
    assert.match(prompts[0]!, /optional additions as deferred follow-ups outside the proposed scope/)
    assert.match(prompts[1]!, /Cover existing examples/)
    assert.match(prompts[1]!, /Synthesize the final implementation plan/)
    const approveDocument = await editorActionDocument(serializeRelayMarkdown(contract), contract, input)
    const approved = await worker.request('relay.approvePlan', { ...input, ...approveDocument })
    assert.equal(approved.ok, true)
    const saved = parseRelayMarkdown(readFileSync(fullPath, 'utf8')).contract
    assert.deepEqual(saved?.planning, planning)
    assert.equal(saved?.approvedPlan?.text, longPlan)
    assert.ok(buildTurnPromptFileContent({ role: 'implement', contract: saved!, contractRelativePath: relativePath })
      .includes(longPlan))

    // The review challenges the approach and sends its evidence back to the enabled planner.
    const failure = {
      verdict: 'FAIL' as const, summary: 'The example contradicts the documented behavior.', evidence: 'docs/parser.md:12',
      counterexample: { input: 'quoted value', expected: 'keeps quotes', actual: 'drops quotes', fileHint: 'docs/parser.md', convertedToTest: false }
    }
    writeFileSync(fullPath, serializeRelayMarkdown({ ...saved!, phase: 'gate', fixRound: 1, review: failure }))
    setTestRunnerForTests(async () => ({ exitCode: 1, stdout: 'Example verification failed.', stderr: '' }))
    const failedVerification = await worker.request('relay.runTests', input)
    assert.equal(failedVerification.ok, false)
    assert.match(failedVerification.state.activeContract?.lastTestStatus ?? '', /FAIL/)
    const replan = await worker.request('relay.gateDecision', { ...input, decision: 'replanWithFindings' })
    assert.equal(replan.ok, true)
    const reopened = parseRelayMarkdown(readFileSync(fullPath, 'utf8')).contract!
    assert.equal(reopened.phase, 'plan')
    assert.equal(reopened.approvedPlan, undefined)
    assert.equal(reopened.review.verdict, 'PENDING')
    assert.equal(reopened.fixRound, 0)
    assert.equal(prompts.length, 2)
    assert.equal((await worker.request('relay.approvePlan', input)).ok, false)
    assert.equal((await worker.request('relay.runPlanning', input)).ok, true)
    const replanningPrompt = prompts.at(-1)!
    assert.match(replanningPrompt, /Final documentation plan/)
    assert.match(replanningPrompt, /drops quotes/)
    assert.match(replanningPrompt, /Example verification failed/)
    assert.match(replanningPrompt, /Example change to the parser documentation/)
    assert.equal((await worker.request('relay.approvePlan', input)).ok, true)
  } finally {
    await worker?.deactivate()
    setExecRunnerForTests(null)
    setTestRunnerForTests(null)
    process.env.PATH = previousPath
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('creating a contract twice opens a clean file and both creation paths use saved agent defaults', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'agent-relay-defaults-'))
  try {
    const host = createWorkspaceHost(wsDir, {
      defaultImplementerHarness: 'codex',
      defaultImplementerModel: 'Harness default',
      defaultReviewerHarness: 'claude',
      defaultReviewerModel: 'Harness default'
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      const originalContract = createDefaultRelayContract({
        id: 'harness-defaults',
        phase: 'accepted',
        goal: 'Old goal',
        scope: ['Old scope'],
        edgeCases: [{ text: 'Old edge case', checked: true }]
      })
      const original = serializeRelayMarkdown(originalContract)
      const existingPath = path.join(wsDir, 'harness-defaults.relay.md')
      writeFileSync(existingPath, original)

      const fresh = parseRelayMarkdown((await worker.request('relay.newContractDraft')).markdown).contract!
      assert.deepEqual(fresh.planning, DEFAULT_PLANNING)
      assert.equal(getPlanningSteps(fresh.planning!).length, 1)
      const preset: PlanningConfig = {
        ...parsePlanningConfig({}),
        drafter: { ...DEFAULT_PLANNING.drafter, model: 'opus', effort: 'high' },
        critic: { ...DEFAULT_PLANNING.critic, disabled: true }
      }
      await host.worker.call('storage.set', { key: PLANNING_DEFAULTS_KEY, value: planningConfigFields(preset) })
      const result = await worker.request('relay.createContract', { title: 'Harness Defaults' })
      assert.equal(result.ok, true)
      assert.equal(result.state.activeRelativePath, 'harness-defaults-2.relay.md')
      const { contract } = parseRelayMarkdown(readFileSync(path.join(wsDir, 'harness-defaults-2.relay.md'), 'utf8'))
      assert.equal(contract?.implementer.harness, 'codex')
      assert.equal(contract.implementer.model, '')
      assert.equal(contract.reviewer.harness, 'claude')
      assert.equal(contract.reviewer.model, '')
      assert.deepEqual(contract.planning, preset)
      assert.equal(contract.goal, '')
      assert.deepEqual(contract.scope, [])
      assert.deepEqual(contract.edgeCases, [])
      assert.equal(contract.phase, 'plan')
      assert.equal((await worker.request('relay.createContract', { title: 'Harness Defaults' })).state.activeRelativePath,
        'harness-defaults-3.relay.md')

      const template = readFileSync(path.join(process.cwd(), 'templates/default.md'), 'utf8')
      assert.equal(isNewRelayTemplate(template), true)
      assert.equal(isNewRelayTemplate(template.replace('## Goal', '## Goal\nA retained goal')), false)
      const firstDraft = parseRelayMarkdown((await worker.request('relay.newContractDraft')).markdown).contract!
      const secondDraft = parseRelayMarkdown((await worker.request('relay.newContractDraft')).markdown).contract!
      assert.notEqual(firstDraft.id, secondDraft.id)
      assert.deepEqual(firstDraft.planning, preset)
      assert.equal(firstDraft.goal, '')
      assert.deepEqual(firstDraft.scope, [])
      assert.deepEqual(firstDraft.edgeCases, [])
      assert.equal(isNewRelayTemplate(serializeRelayMarkdown(firstDraft)), false)
      assert.match((await worker.request('relay.runPlanning', { relayId: firstDraft.id, contract: firstDraft })).message,
        /Save this Relay contract/)
      assert.equal(readFileSync(existingPath, 'utf8'), original)
      assert.equal((await worker.request('relay.getState', { selectRelayId: contract.id })).activeRelativePath,
        'harness-defaults-2.relay.md')
    } finally {
      await worker.deactivate()
    }
  } finally {
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('full relay lifecycle: create -> plan gate -> implement -> headless review FAIL -> fix 1/1 -> interactive review PASS + hook guard -> accept', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'agent-relay-ws-'))
  writeFileSync(path.join(wsDir, 'package.json'), '{"name":"demo","scripts":{"test":"node --test"}}')

  const host = createWorkspaceHost(wsDir, { defaultSequentialPlanning: false })
  const previousPath = process.env.PATH
  const binDir = path.join(wsDir, 'bin')
  const agyPath = path.join(binDir, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  const launchedCliCalls: string[][] = []
  const execCalls: { command: string; args: string[] }[] = []

  setOrcaCliRunnerForTests(async (args) => {
    launchedCliCalls.push([...args])
    return {
      ok: true,
      result: {
        outcome: {
          kind: 'terminal',
          handle: `term-${launchedCliCalls.length}`
        }
      }
    }
  })

  setTestRunnerForTests(async () => ({ exitCode: 1, stdout: 'FAIL empty input test', stderr: '' }))
  let reviewerReportsPass = false
  setExecRunnerForTests(async (command, args) => {
    execCalls.push({ command, args: [...args] })
    const cmdBase = path.basename(command).toLowerCase()
    if (cmdBase === 'git') {
      if (args[0] === 'status') return { exitCode: 0, stdout: ' M src/app.ts\n', stderr: '' }
      return {
        exitCode: 0,
        stdout: 'diff --git a/src/app.ts b/src/app.ts\n+return x;\n',
        stderr: ''
      }
    }
    if (command === agyPath && args.includes('--output-format') && args.includes('json')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(reviewerReportsPass ? {
          verdict: 'PASS', summary: 'No code findings', evidence: 'Reviewed src/app.ts'
        } : {
          verdict: 'FAIL',
          summary: 'Missing guard on empty input',
          evidence: 'npm test exited 1',
          counterexample: {
            input: '""',
            expected: 'returns null',
            actual: 'throws TypeError',
            fileHint: 'src/app.ts:14'
          }
        }),
        stderr: ''
      }
    }
    return { exitCode: 1, stdout: 'FAIL empty input test', stderr: '' }
  })

  try {
    mkdirSync(binDir)
    writeFileSync(agyPath, process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    process.env.PATH = [binDir, previousPath].filter(Boolean).join(path.delimiter)
    const worker = await mountWorker(workerModule, { host })

    // 1. Create contract
    const created = await worker.request('relay.createContract', {
      title: 'Handle empty input safely',
      fileName: 'empty-input'
    })
    assert.equal(created.ok, true)
    assert.equal(created.state.contracts.length, 1)
    const relPath = created.state.activeRelativePath!
    assert.equal(relPath, 'empty-input.relay.md')

    // 2. Plan gate blocks Implement while placeholder edge case is unchanged
    const blockedImpl = await worker.request('relay.runImplement', { relativePath: relPath })
    assert.equal(blockedImpl.ok, false)
    assert.match(blockedImpl.message, /Goal must describe|Add at least 1 plausible Edge Case/)

    // 3. Populate valid Goal + Edge Case + cross-model Antigravity config
    const validContract = createDefaultRelayContract({
      id: 'empty-input',
      title: 'Handle empty input safely',
      goal: 'Return null instead of throwing on empty input.',
      edgeCases: [{ text: 'Empty string "" returns null cleanly', checked: false }],
      implementMode: 'interactive',
      reviewMode: 'headless',
      maxFixRounds: 1,
      implementer: { harness: 'antigravity', model: 'claude-sonnet-5-5-high', effort: 'high' },
      reviewer: { harness: 'antigravity', model: 'gemini-4-hydrogen-high', effort: 'high' }
    })
    writeFileSync(path.join(wsDir, relPath), serializeRelayMarkdown(validContract), 'utf8')

    // 4. Run Implement (Interactive Tab via orca agent launch)
    const implRes = await worker.request('relay.runImplement', {
      relayId: validContract.id,
      contract: validContract
    })
    assert.equal(implRes.ok, true)
    assert.equal(implRes.state.activeContract?.phase, 'implement')
    assert.equal(implRes.state.activeSession?.terminalId, 'term-1')
    assert.equal(launchedCliCalls.length, 1)
    assert.ok(launchedCliCalls[0]!.includes('claude-sonnet-5-5-high'))
    assert.ok(existsSync(path.join(wsDir, '.orca', 'relay', 'empty-input.turn.md')))
    assert.ok(existsSync(path.join(wsDir, '.orca', 'relay', '.gitignore')))

    const finishWriter = (terminalId: string) => worker.emit('agent.status.changed', {
      workspaceId: 'ws-test-1', paneKey: 'writer', terminalId, state: 'done', receivedAt: Date.now()
    })
    assert.equal((await worker.request('relay.runReview', { relayId: validContract.id })).ok, false)
    writeHandoff(wsDir, validContract.id)
    assert.equal((await worker.request('relay.runReview', { relayId: validContract.id })).ok, false,
      'Even a matching receipt must wait for the running writer to finish')
    await finishWriter(implRes.state.activeSession!.terminalId!)
    reviewerReportsPass = true
    const rejectedPass = await worker.request('relay.runReview', { relayId: validContract.id })
    assert.equal(rejectedPass.ok, false)
    assert.match(rejectedPass.message, /Verification failed/)
    assert.equal(rejectedPass.state.activeContract?.review.verdict, 'PENDING')
    assert.match(rejectedPass.state.activeContract?.lastTestStatus ?? '', /^FAIL/)
    assert.deepEqual(rejectedPass.state.operation, { kind: 'verify', state: 'failed' })
    for (const { args } of execCalls.filter(call => path.basename(call.command).toLowerCase() === 'git')) {
      assert.ok(args.includes(':(exclude,icase,glob)**/*.relay.md'))
      assert.ok(args.includes(':(exclude,icase,glob)**/.orca/**'))
    }
    reviewerReportsPass = false

    // 5. Run Headless Review -> receives FAIL + structured counterexample
    const revRes = await worker.request('relay.runReview', { relayId: validContract.id })
    assert.equal(revRes.ok, true, revRes.message)
    assert.equal(revRes.state.activeContract?.review.verdict, 'FAIL')
    assert.equal(revRes.state.activeContract?.review.counterexample?.fileHint, 'src/app.ts:14')
    const turnFileOnReview = readFileSync(
      path.join(wsDir, '.orca', 'relay', 'empty-input.turn.md'),
      'utf8'
    )
    assert.match(turnFileOnReview, /Read-Only Reviewer/)
    assert.match(turnFileOnReview, /diff --git a\/src\/app\.ts/)
    assert.match(turnFileOnReview, /Exit code: 1/)

    // 6. Convert Counterexample & Run Fix (1/1)
    const fixRes = await worker.request('relay.convertCounterexampleAndFix', {
      relayId: validContract.id
    })
    assert.equal(fixRes.ok, true)
    assert.equal(fixRes.state.activeContract?.phase, 'fix')
    assert.equal(fixRes.state.activeContract?.fixRound, 1)
    assert.equal(fixRes.state.activeContract?.edgeCases.length, 2)
    assert.equal(fixRes.state.activeContract?.review.counterexample?.convertedToTest, true)

    // Trying to start a second fix round past maxFixRounds (1) must fail
    const secondFix = await worker.request('relay.convertCounterexampleAndFix', {
      relayId: validContract.id
    })
    assert.equal(secondFix.ok, false)
    assert.match(secondFix.message, /already running/)
    await finishWriter(fixRes.state.activeSession!.terminalId!)
    const premature = await worker.request('relay.runReview', { relayId: validContract.id })
    assert.equal(premature.ok, false, 'A completed Implement receipt cannot release the subsequent Fix')
    assert.match(premature.message, /Waiting for the writer/)
    writeHandoff(wsDir, validContract.id)
    assert.match((await worker.request('relay.convertCounterexampleAndFix', { relayId: validContract.id })).message, /Fix round limit reached/)

    // 7. Switch Reviewer to Interactive mode -> test agent.launch.before & agent.tool.before guard!
    const interactiveReviewContract = {
      ...fixRes.state.activeContract!,
      reviewMode: 'interactive' as const
    }
    const interactiveRevRes = await worker.request('relay.runReview', {
      relayId: validContract.id,
      contract: interactiveReviewContract
    })
    assert.equal(interactiveRevRes.ok, true)
    const reviewerTermId = interactiveRevRes.state.activeSession?.terminalId
    assert.ok(reviewerTermId)

    // agent.launch.before injects --mode plan --sandbox for Antigravity Reviewer
    const launchHook = await worker.hooks.fire('agent.launch.before', {
      agent: 'antigravity',
      workspaceId: 'ws-test-1',
      workspaceKind: 'worktree',
      terminalId: reviewerTermId!,
      command: 'agy',
      env: {}
    })
    assert.equal(launchHook.kind, 'continue')
    if (launchHook.kind === 'continue') {
      assert.match(launchHook.event.command, /--mode plan --sandbox/)
    }

    // agent.tool.before blocks write_file & mutating bash for Reviewer, allows read_file
    const blockedWrite = await worker.hooks.fire('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-test-1',
      terminalId: reviewerTermId!,
      tool: 'write_file',
      input: { path: 'src/app.ts' }
    })
    assert.equal(blockedWrite.kind, 'deny')

    const allowedRead = await worker.hooks.fire('agent.tool.before', {
      agent: 'claude',
      workspaceId: 'ws-test-1',
      terminalId: reviewerTermId!,
      tool: 'read_file',
      input: { path: 'src/app.ts' }
    })
    assert.equal(allowedRead.kind, 'continue')

    // Capture verdict from Reviewer terminal
    const otherContract = createDefaultRelayContract({ id: 'other', title: 'Other task' })
    const otherMarkdown = serializeRelayMarkdown(otherContract)
    const otherPath = path.join(wsDir, 'other.relay.md')
    writeFileSync(otherPath, otherMarkdown, 'utf8')
    const incorrectCapture = await worker.request('relay.captureVerdict', { relayId: otherContract.id })
    assert.equal(incorrectCapture.ok, false)
    assert.equal(readFileSync(otherPath, 'utf8'), otherMarkdown)
    const capRes = await worker.request('relay.captureVerdict', { relayId: validContract.id })
    assert.equal(capRes.ok, true)
    assert.equal(capRes.state.activeContract?.review.verdict, 'PASS')
    assert.equal(capRes.state.activeContract?.phase, 'gate')

    // 8. Update agent routing & test command from panel config RPC
    const updateCfg = await worker.request('relay.updateContractConfig', {
      relayId: validContract.id,
      implementer: { harness: 'gemini', model: 'gemini-2.5-pro', effort: 'medium' },
      implementMode: 'headless',
      testCommand: 'pytest -q'
    })
    assert.equal(updateCfg.ok, true)
    assert.equal(updateCfg.state.activeContract?.implementer.harness, 'gemini')
    assert.equal(updateCfg.state.activeContract?.implementer.model, 'gemini-2.5-pro')
    assert.equal(updateCfg.state.activeContract?.implementMode, 'headless')
    assert.equal(updateCfg.state.activeContract?.testCommand, 'pytest -q')

    // Reject unsafe test command
    const badCfg = await worker.request('relay.updateContractConfig', {
      relayId: validContract.id,
      testCommand: 'pytest; rm -rf /'
    })
    assert.equal(badCfg.ok, false)

    // 9. Turn on autoReview, launch interactive Implement, fire agent.status.changed done -> auto-runs Review!
    const autoCfg = await worker.request('relay.updateContractConfig', {
      relayId: validContract.id,
      autoReview: true,
      implementMode: 'interactive',
      reviewMode: 'headless',
      testCommand: 'npm test'
    })
    assert.equal(autoCfg.state.activeContract?.autoReview, true)

    const autoImpl = await worker.request('relay.runImplement', {
      relayId: validContract.id
    })
    assert.equal(autoImpl.ok, true)
    const implTermId = autoImpl.state.activeSession?.terminalId
    assert.ok(implTermId)

    const turnFileAbs = path.join(wsDir, '.orca', 'relay', `${validContract.id}.turn.md`)
    assert.equal(existsSync(turnFileAbs), true)

    const reads = host.callsOf('workspace.readContext').length
    const posts = worker.posts.length
    const terminalEvent = { workspaceId: 'ws-test-1', paneKey: 'pane-impl', terminalId: implTermId!, receivedAt: Date.now() }
    await Promise.all(Array.from({ length: 128 }, (_, i) => worker.emit('agent.status.changed', {
      ...terminalEvent, state: i % 2 ? 'waiting' : 'working'
    })))
    await waitUntil(() => worker.posts.length > posts, 'The final agent status should reach the editor')
    assert.equal(worker.posts.length, posts + 1)
    assert.equal((worker.posts.at(-1)?.payload as { activeSession: { state: string } }).activeSession.state, 'waiting')
    assert.equal(host.callsOf('workspace.readContext').length, reads)

    const otherSelected = await worker.request('relay.getState', { selectRelativePath: 'other.relay.md' })
    assert.equal(otherSelected.activeContract?.id, otherContract.id)
    let automaticTestRuns = 0
    setTestRunnerForTests(async () => {
      automaticTestRuns++
      return { exitCode: 1, stdout: 'FAIL empty input test', stderr: '' }
    })
    const beforeDone = worker.posts.length
    await worker.emit('agent.status.changed', { ...terminalEvent, state: 'done',
      mainAgent: { state: 'working', stateStartedAt: Date.now() } })
    const parentWorking = await worker.request('relay.getState', { selectRelayId: validContract.id })
    assert.equal(parentWorking.activeSession?.state, 'working')
    await worker.emit('agent.status.changed', { ...terminalEvent, state: 'done' })
    const tooEarly = await worker.request('relay.runReview', { relayId: validContract.id })
    assert.equal(tooEarly.ok, false)
    assert.equal(automaticTestRuns, 0)
    writeHandoff(wsDir, validContract.id)
    await Promise.all(Array.from({ length: 128 }, () => worker.emit('agent.status.changed', { ...terminalEvent, state: 'done' })))
    assert.equal(automaticTestRuns, 0, 'Acknowledgements must not wait for the reviewer')
    await waitUntil(() => worker.posts.slice(beforeDone).some(p => p.event === 'relay.stateChanged' &&
      (p.payload as { lastNotice?: string }).lastNotice?.startsWith('Headless Review verdict:') &&
      (p.payload as { activeContract?: { phase: string } }).activeContract?.phase === 'gate'), 'Review should finish publishing')
    assert.equal(automaticTestRuns, 1)
    const postAutoState = await worker.request('relay.getState', { selectRelayId: validContract.id })
    assert.equal(postAutoState.activeContract?.phase, 'gate')
    assert.equal(readFileSync(otherPath, 'utf8'), otherMarkdown)

    // A failed verification cannot be overridden at the gate. Verify the full suite before accepting.
    const blocked = await worker.request('relay.gateDecision', { relayId: validContract.id, decision: 'accept' })
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /full verification suite/)
    setTestRunnerForTests(async () => ({ exitCode: 0, stdout: 'All tests passed', stderr: '' }))
    const finalTests = await worker.request('relay.runTests', { relayId: validContract.id })
    assert.equal(finalTests.ok, true, finalTests.message)

    // 10. Human Gate: Accept cleans up temporary .turn.md and returns suggestedCommitMessage
    const acceptRes = await worker.request('relay.gateDecision', {
      relayId: validContract.id,
      decision: 'accept'
    })
    assert.equal(acceptRes.ok, true)
    assert.equal(acceptRes.state.activeContract?.phase, 'accepted')
    assert.equal(existsSync(turnFileAbs), false)
    assert.ok(acceptRes.state.suggestedCommitMessage)
    assert.match(acceptRes.state.suggestedCommitMessage!, /fix: Handle empty input safely/)

    // 11. Cancel mid-Review stops before launching interactive or headless Reviewer
    await worker.request('relay.updateContractConfig', {
      relayId: validContract.id,
      reviewMode: 'interactive'
    })
    const launchesBeforeCancel = host.callsOf('agent.launch').length
    let cancelSignalSeen = false
    let verificationStarted!: () => void
    const verifying = new Promise<void>((resolve) => { verificationStarted = resolve })
    setTestRunnerForTests(
      (_workspace, _command, _policy, signal) =>
        new Promise((resolve) => {
          verificationStarted()
          const timer = setTimeout(() => resolve({ exitCode: 0, stdout: 'ok', stderr: '' }), 250)
          signal?.addEventListener(
            'abort',
            () => {
              cancelSignalSeen = true
              clearTimeout(timer)
              resolve({ exitCode: 1, stdout: '', stderr: 'aborted' })
            },
            { once: true }
          )
        })
    )
    const acknowledged = await worker.request('relay.runReview', { relayId: validContract.id, background: true })
    assert.equal(acknowledged.ok, true, acknowledged.message)
    assert.deepEqual(acknowledged.state.operation, { kind: 'review', state: 'running' })
    await verifying
    const cancelRes = await worker.request('relay.cancelAction')
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelSignalSeen, true)
    const canceledReview = await worker.request('relay.getState')
    assert.equal(canceledReview.lastError, null)
    assert.deepEqual(canceledReview.operation, { kind: 'review', state: 'stopped' })
    assert.equal(host.callsOf('agent.launch').length, launchesBeforeCancel)

    const diskParsed = parseRelayMarkdown(readFileSync(path.join(wsDir, relPath), 'utf8'))
    assert.equal(diskParsed.contract?.phase, 'accepted')
    assert.ok(execCalls.length > 0)

    host.respond('terminal.close', { closed: true })
    const interactive = await worker.request('relay.runImplement', {
      relayId: validContract.id,
      contract: { ...diskParsed.contract!, implementer: validContract.implementer, autoReview: true }
    })
    assert.equal(interactive.ok, true, interactive.message)
    assert.equal(interactive.state.canStopInteractive, true)
    const terminalId = interactive.state.activeSession!.terminalId!
    const owner = { workspaceId: 'ws-test-1', relayId: validContract.id, relativePath: relPath, terminalId }
    assert.equal((await worker.request('relay.cancelAction', { ...owner, relativePath: 'other.relay.md' })).ok, false)
    assert.equal(host.callsOf('terminal.close').length, 0)
    const stopResult = await worker.request('relay.cancelAction', owner)
    assert.equal(stopResult.ok, true, stopResult.message)
    assert.equal(host.callsOf('terminal.close').length, 1)
    await worker.emit('agent.status.changed', {
      workspaceId: owner.workspaceId, paneKey: 'stopped-implement', terminalId, state: 'done', receivedAt: Date.now()
    })
    const stopped = await worker.request('relay.getState')
    assert.equal(stopped.activeContract?.phase, 'implement')
    assert.equal(stopped.activeSession?.state, 'canceled')

    // Verify PHP & Python workspace test command detection
    const phpDir = path.join(wsDir, '_php_app')
    mkdirSync(path.join(phpDir, 'vendor', 'bin'), { recursive: true })
    writeFileSync(path.join(phpDir, 'package.json'), '{}', 'utf8')
    writeFileSync(path.join(phpDir, 'artisan'), '#!/usr/bin/env php', 'utf8')
    assert.equal(detectDefaultTestCommand(phpDir), 'php artisan test')

    const phpunitDir = path.join(wsDir, '_phpunit_app')
    mkdirSync(path.join(phpunitDir, 'vendor', 'bin'), { recursive: true })
    writeFileSync(path.join(phpunitDir, 'phpunit.xml'), '<phpunit/>', 'utf8')
    writeFileSync(path.join(phpunitDir, 'vendor', 'bin', 'pest'), '', 'utf8')
    assert.equal(detectDefaultTestCommand(phpunitDir), './vendor/bin/pest')

    const pyDir = path.join(wsDir, '_py_app')
    mkdirSync(pyDir, { recursive: true })
    writeFileSync(path.join(pyDir, 'pyproject.toml'), '[project]\nname="x"\n', 'utf8')
    assert.equal(detectDefaultTestCommand(pyDir), 'pytest')

    await worker.deactivate()
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    setTestRunnerForTests(null)
    setExecRunnerForTests(null)
    setOrcaCliRunnerForTests(null)
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('a failed headless Fix preserves its round and the error survives a worker restart', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-fix-retry-'))
  const relativePath = 'fix-retry.relay.md'
  const file = path.join(root, relativePath)
  const host = createWorkspaceHost(root, { customCommandTemplate: 'test-review-cli {promptFile}' })
  let original = serializeRelayMarkdown(createDefaultRelayContract({
    id: 'fix-retry',
    phase: 'review',
    implementMode: 'headless',
    implementer: { harness: 'custom', model: '', effort: 'default' },
    review: {
      verdict: 'FAIL', summary: 'Greeting needs punctuation.', evidence: 'hello.ts',
      counterexample: { input: 'greet()', expected: 'hello!', actual: 'hello', fileHint: 'hello.ts', convertedToTest: false }
    }
  }))
  writeFileSync(file, original)
  try {
    setExecRunnerForTests(async () => {
      assert.equal(readFileSync(file, 'utf8'), original)
      return { exitCode: 1, stdout: '', stderr: 'Fix CLI stopped before completing.' }
    })
    const firstWorker = await mountWorker(workerModule, { host })
    try {
      setTestRunnerForTests(async () => ({ exitCode: 0, stdout: 'passed', stderr: '' }))
      const verification = await firstWorker.request('relay.runTests', { relativePath })
      assert.equal(verification.ok, true, verification.message)
      original = readFileSync(file, 'utf8')
      const attempt = await firstWorker.request('relay.convertCounterexampleAndFix', { relativePath })
      assert.equal(attempt.ok, false)
      assert.match(attempt.message, /Fix CLI stopped before completing/)
      assert.equal(attempt.state.activeContract?.fixRound, 0)
      assert.equal(readFileSync(file, 'utf8'), original)
    } finally {
      await firstWorker.deactivate()
    }

    setExecRunnerForTests(async () => ({ exitCode: 0, stdout: 'Fixed.', stderr: '' }))
    const secondWorker = await mountWorker(workerModule, { host })
    try {
      const recovered = await secondWorker.request('relay.getState')
      assert.match(recovered.lastError ?? '', /Fix CLI stopped before completing/)
      assert.equal(recovered.lastTestRun?.superseded, true)
      const staleGate = await secondWorker.request('relay.gateDecision', { relativePath, decision: 'accept' })
      assert.equal(staleGate.ok, false)
      assert.match(staleGate.message, /full verification suite/)
      const retried = await secondWorker.request('relay.convertCounterexampleAndFix', { relativePath })
      assert.equal(retried.ok, true, retried.message)
      assert.equal(retried.state.activeContract?.fixRound, 1)
      assert.equal(retried.state.lastError, null)
    } finally {
      await secondWorker.deactivate()
    }
  } finally {
    setTestRunnerForTests(null)
    setExecRunnerForTests(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('OpenRouter implement, review and fix use the exact current role models and only the worker receives the saved key', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-openrouter-'))
  const relativePath = 'routing.relay.md'
  const file = path.join(root, relativePath)
  const key = 'sk-or-v1-fake-key-for-offline-tests-only'
  const originalFetch = globalThis.fetch
  const host = createWorkspaceHost(root)
  const requests: string[] = []
  let response: object = { edits: [] }
  let status = 200
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://openrouter.ai/api/v1/chat/completions')
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + key)
    assert.equal(init?.redirect, 'error')
    const body = String(init?.body)
    assert.ok(!body.includes(key))
    requests.push(JSON.parse(body).model)
    return Response.json(status === 200
      ? {
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response) } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.25 }
        }
      : { error: { message: key } }, { status })
  }
  setExecRunnerForTests(async (command) => {
    assert.equal(command, 'git')
    return { exitCode: 0, stdout: '', stderr: '' }
  })
  setTestRunnerForTests(async () => ({ exitCode: 0, stdout: 'isolated checks passed', stderr: '' }))
  try {
    const original = createDefaultRelayContract({
      id: 'routing', goal: 'Create and update the greeting using the selected model.',
      scope: ['hello.ts'], edgeCases: [{ text: 'Switching models keeps role choices independent.', checked: false }]
    })
    writeFileSync(file, serializeRelayMarkdown(original))
    const worker = await mountWorker(workerModule, { host })
    try {
      const first = 'sample/implement-v1:free'
      const second = '~other/new-implementer'
      const reviewer = '@preset/team-review'
      const update = await worker.request('relay.updateContractConfig', {
        relativePath, implementer: { harness: 'openrouter', model: first },
        reviewer: { harness: 'openrouter', model: reviewer }
      })
      assert.equal(update.state.activeContract?.implementMode, 'headless')
      const missingKey = await worker.request('relay.runImplement', { relativePath })
      assert.equal(missingKey.ok, false)
      assert.match(missingKey.message, /Save an OpenRouter API key/)
      assert.equal(requests.length, 0)

      host.respond('secrets.get', { value: key })
      response = { edits: [{ path: 'hello.ts', before: null, after: 'hello\r\n' }] }
      const implement = await worker.request('relay.runImplement', { relativePath })
      assert.equal(implement.ok, true, implement.message)
      assert.equal(implement.state.busy, false)
      assert.equal(readFileSync(path.join(root, 'hello.ts'), 'utf8'), 'hello\r\n')
      assert.match(readFileSync(file, 'utf8'), /\[implement\] OpenRouter reported 10 input tokens, 2 output tokens, 0.25 credits/)

      response = { verdict: 'FAIL', summary: 'Greeting needs punctuation.', evidence: 'hello.ts',
        counterexample: { input: 'greet()', expected: 'hello!', actual: 'hello', fileHint: 'hello.ts' } }
      const contractBeforeReview = readFileSync(file, 'utf8')
      const reviewFetch = globalThis.fetch
      globalThis.fetch = (url, init) => {
        assert.equal(readFileSync(file, 'utf8'), contractBeforeReview)
        return reviewFetch(url, init)
      }
      const review = await worker.request('relay.runReview', { relativePath })
      globalThis.fetch = reviewFetch
      assert.equal(review.ok, true, review.message)
      assert.equal(review.state.activeContract?.review.verdict, 'FAIL')
      assert.match(readFileSync(file, 'utf8'), /\[review\] OpenRouter reported 10 input tokens, 2 output tokens, 0.25 credits/)
      const swap = await worker.request('relay.updateContractConfig', { relativePath, implementer: { model: second } })
      assert.equal(swap.state.activeContract?.reviewer.model, reviewer)
      status = 429
      const failedFix = await worker.request('relay.convertCounterexampleAndFix', { relativePath })
      assert.equal(failedFix.ok, false)
      assert.equal(failedFix.state.activeContract?.fixRound, 0)
      status = 200
      const fetchChat = globalThis.fetch
      globalThis.fetch = async (url, init) => {
        const { messages } = JSON.parse(String(init?.body))
        response = messages.length === 2 ? { read: ['hello.ts'] }
          : { edits: [{ path: 'hello.ts', before: 'hello', after: 'hello!' }] }
        return fetchChat(url, init)
      }
      const fix = await worker.request('relay.convertCounterexampleAndFix', { relativePath })
      assert.equal(fix.ok, true, fix.message)
      assert.equal(readFileSync(path.join(root, 'hello.ts'), 'utf8'), 'hello!\r\n')
      assert.match(readFileSync(file, 'utf8'), /\[fix\] OpenRouter reported 20 input tokens, 4 output tokens, 0.5 credits/)
      globalThis.fetch = fetchChat
      const otherReviewer = 'another/new-reviewer'
      await worker.request('relay.updateContractConfig', { relativePath, reviewer: { model: otherReviewer } })
      response = { edits: [{ path: 'forbidden.ts', before: null, after: 'x' }] }
      const invalidReview = await worker.request('relay.runReview', { relativePath })
      assert.equal(invalidReview.ok, false)
      assert.equal(existsSync(path.join(root, 'forbidden.ts')), false)
      assert.deepEqual(requests, [first, reviewer, second, second, second, otherReviewer])

      status = 401
      const denied = await worker.request('relay.runImplement', { relativePath })
      assert.equal(denied.ok, false)
      assert.match(denied.message, /401/)
      assert.ok(!JSON.stringify([denied, worker.posts, host.data().storage]).includes(key))
      assert.ok(!readFileSync(file, 'utf8').includes(key))
      assert.ok(!readFileSync(path.join(root, '.orca', 'relay', 'routing.turn.md'), 'utf8').includes(key))

      let notifyStarted!: () => void
      const fetching = new Promise<void>(resolve => { notifyStarted = resolve })
      let notifyCanceled!: () => void
      const canceled = new Promise<void>(resolve => { notifyCanceled = resolve })
      globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
        notifyStarted()
        init!.signal!.addEventListener('abort', () => {
          notifyCanceled()
          reject(new Error('aborted'))
        }, { once: true })
      })
      const started = await worker.request('relay.runImplement', { relativePath, background: true })
      assert.equal(started.ok, true)
      assert.equal(started.state.busy, true)
      await fetching
      const overlap = await worker.request('relay.runImplement', { relativePath })
      assert.equal(overlap.ok, false)
      assert.equal((await worker.request('relay.cancelAction')).ok, true)
      await canceled
      const canceledState = await worker.request('relay.getState')
      assert.equal(canceledState.busy, false)
      assert.equal(canceledState.activeSession?.state, 'canceled')
    } finally {
      await worker.deactivate()
    }
  } finally {
    globalThis.fetch = originalFetch
    setExecRunnerForTests(null)
    setTestRunnerForTests(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('headless Implement and Fix acknowledge before exit and auto-review the starting worktree exactly once', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-background-'))
  const first = path.join(root, 'first')
  const second = path.join(root, 'second')
  const relativePath = 'task.relay.md'
  const previousPath = process.env.PATH
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  let finishImplementation!: () => void
  const implementationExited = new Promise<void>(resolve => { finishImplementation = resolve })
  try {
    mkdirSync(first)
    mkdirSync(second)
    const binDir = path.join(root, 'bin')
    mkdirSync(binDir)
    for (const harness of ['codex', 'claude']) {
      const executable = path.join(binDir, process.platform === 'win32' ? `${harness}.cmd` : harness)
      writeFileSync(executable, process.platform === 'win32' ? '@exit /b 0\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    }
    process.env.PATH = [binDir, previousPath].filter(Boolean).join(path.delimiter)

    const contract = createDefaultRelayContract({
      id: 'task',
      goal: 'Keep duration parsing within the supported range.',
      edgeCases: [{ text: 'Refuse values outside the safe integer range.', checked: false }],
      implementMode: 'headless',
      reviewMode: 'headless',
      autoReview: true,
      implementer: { harness: 'codex', model: '', effort: 'high' },
      reviewer: { harness: 'claude', model: '', effort: 'default' }
    })
    const original = serializeRelayMarkdown(contract)
    writeFileSync(path.join(first, relativePath), original)
    writeFileSync(path.join(second, relativePath), original)

    const host = createWorkspaceHost(first)
    function focus(id: string) {
      host.respond('workspace.readContext', {
        workspaceId: id, branch: 'feat/relay-mvp', displayName: 'demo-repo', terminals: []
      })
    }
    host.respond('workspace.list', {
      workspaces: [first, second].map((workspace, index) => ({
        id: `ws-test-${index + 1}`, kind: 'worktree', path: workspace, name: 'demo-repo',
        branch: 'feat/relay-mvp', project: 'demo-repo', projectId: 'proj-1', hostId: 'local'
      })),
      truncated: false
    })

    let implementationRuns = 0
    let reviewRuns = 0
    let testRuns = 0
    setTestRunnerForTests(async (workspace) => {
      assert.equal(workspace, first)
      testRuns++
      return { exitCode: 0, stdout: 'Verification completed.', stderr: '' }
    })
    setExecRunnerForTests(async (command, _args, workspace) => {
      assert.equal(workspace, first)
      if (path.basename(command).startsWith('codex')) {
        implementationRuns++
        if (implementationRuns === 1) await implementationExited
      }
      if (path.basename(command).startsWith('claude')) {
        reviewRuns++
        return {
          exitCode: 0,
          stdout: JSON.stringify(reviewRuns === 1 ? {
            verdict: 'FAIL', summary: 'One boundary case needs a regression test.', evidence: 'Read the parser.',
            counterexample: { input: '9007199254740993', expected: 'Reject', actual: 'Rounded', fileHint: 'src/parse.ts' }
          } : { verdict: 'PASS', summary: 'The boundary case is covered.', evidence: 'Verification completed.' }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    })

    worker = await mountWorker(workerModule, { host })
    const request = { relativePath, relayId: 'task', workspaceId: 'ws-test-1', background: true }
    const launched = await worker.request('relay.runImplement', request)
    assert.equal(launched.ok, true, launched.message)
    assert.equal(launched.state.activeSession?.state, 'working')
    assert.equal(reviewRuns, 0)

    focus('ws-test-2')
    const elsewhere = await worker.request('relay.getState')
    assert.equal(elsewhere.backgroundTurnElsewhere, true)
    assert.equal(elsewhere.activeSession, null)
    assert.equal((await worker.request('relay.cancelAction', { workspaceId: 'ws-test-2', relativePath })).ok, false)
    finishImplementation()
    async function waitForReview() {
      for (let i = 0; i < 50; i++) {
        const state = await worker!.request('relay.getState')
        if (!state.busy) return state
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      throw new Error('Background workflow did not finish')
    }
    const otherState = await waitForReview()
    assert.equal(otherState.workspaceId, 'ws-test-2')
    assert.equal(otherState.lastNotice, null)
    assert.equal(readFileSync(path.join(second, relativePath), 'utf8'), original)

    focus('ws-test-1')
    const beforeFix = await worker.request('relay.getState')
    assert.equal(beforeFix.activeContract?.review.verdict, 'FAIL', beforeFix.lastError ?? '')
    assert.equal(beforeFix.activeSession?.role, 'review')
    assert.equal(beforeFix.activeSession?.state, 'done')
    const fixing = await worker.request('relay.convertCounterexampleAndFix', request)
    assert.equal(fixing.ok, true, fixing.message)
    assert.equal(fixing.state.activeSession?.role, 'fix')
    const fixed = await waitForReview()
    assert.equal(fixed.activeContract?.review.verdict, 'PASS', fixed.lastError ?? '')
    assert.equal(fixed.activeContract?.fixRound, 1)
    assert.equal(implementationRuns, 2)
    assert.equal(reviewRuns, 2)
    assert.equal(testRuns, 2)
    assert.equal(readFileSync(path.join(second, relativePath), 'utf8'), original)
  } finally {
    finishImplementation()
    await worker?.deactivate()
    process.env.PATH = previousPath
    setExecRunnerForTests(null)
    setTestRunnerForTests(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('a pasted verdict records two blockers and a partially verified PASS keeps the remaining blocker open', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'relay-paste-findings-'))
  const relativePath = 'review.relay.md'
  const file = path.join(root, relativePath)
  const contract = createDefaultRelayContract({ id: 'review-findings', phase: 'review' })
  writeFileSync(file, serializeRelayMarkdown(contract))
  const worker = await mountWorker(workerModule, { host: createWorkspaceHost(root) })
  const issue = (id: string) => ({ id, summary: 'Missing ' + id, evidence: 'Regression failed',
    input: id, expected: 'True', actual: 'False', fileHint: id + '.ts' })
  const capture = (raw: object) => worker.request('relay.captureVerdict', { relativePath, rawText: JSON.stringify(raw) })
  try {
    const failure = { verdict: 'FAIL', summary: 'Two failures', evidence: 'Two test cases',
      findings: [issue('first'), issue('second')], resolvedFindings: [] }
    const received = await capture(failure)
    assert.equal(received.ok, true, received.message)
    const partial = { verdict: 'PASS', summary: 'Fixed first issue', evidence: 'Verified first case',
      findings: [], resolvedFindings: [{ id: 'first', evidence: 'First test passes' }] }
    const result = await capture(partial)
    assert.equal(result.ok, true, result.message)
    assert.equal(result.state.activeContract?.review.verdict, 'FAIL')
    assert.equal((await capture(partial)).ok, true)
    const saved = parseRelayMarkdown(readFileSync(file, 'utf8')).contract!
    assert.equal(saved.phase, 'review')
    assert.deepEqual(saved.review.findings?.map(f => f.id), ['second'])
    assert.equal(saved.handoffLog.filter(entry => entry.includes('[review]')).length, 2)
  } finally {
    await worker.deactivate()
    rmSync(root, { recursive: true, force: true })
  }
})
