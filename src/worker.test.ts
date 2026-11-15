import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { REVIEW_VERDICT_MARKER_END, REVIEW_VERDICT_MARKER_START } from './harnesses'
import { createDefaultRelayContract, parseRelayMarkdown, serializeRelayMarkdown } from './relay-format'
import * as workerModule from './worker'
import { detectDefaultTestCommand, setExecRunnerForTests, setOrcaCliRunnerForTests } from './worker'

function createWorkspaceHost(wsPath: string) {
  return mockHost({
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
        lines: [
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

test('full relay lifecycle: create -> plan gate -> implement -> headless review FAIL -> fix 1/1 -> interactive review PASS + hook guard -> accept', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'agent-relay-ws-'))
  writeFileSync(path.join(wsDir, 'package.json'), '{"name":"demo","scripts":{"test":"node --test"}}')

  const host = createWorkspaceHost(wsDir)
  const launchedCliCalls: string[][] = []
  const execCalls: { command: string; args: string[] }[] = []

  setOrcaCliRunnerForTests(async (args) => {
    launchedCliCalls.push([...args])
    return {
      ok: true,
      result: {
        launch: {
          outcome: {
            kind: 'terminal',
            handle: `term-${launchedCliCalls.length}`
          }
        }
      }
    }
  })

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
    if (args.includes('--output-format') && args.includes('json')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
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
    assert.equal(launchedCliCalls.length, 1)
    assert.ok(launchedCliCalls[0]!.includes('claude-sonnet-5-5-high'))
    assert.ok(existsSync(path.join(wsDir, '.orca', 'relay', 'empty-input.turn.md')))
    assert.ok(existsSync(path.join(wsDir, '.orca', 'relay', '.gitignore')))

    // 5. Run Headless Review -> receives FAIL + structured counterexample
    const revRes = await worker.request('relay.runReview', { relayId: validContract.id })
    assert.equal(revRes.ok, true)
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
    assert.match(secondFix.message, /Fix round limit reached/)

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

    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-test-1',
      paneKey: 'pane-impl',
      terminalId: implTermId!,
      state: 'done',
      receivedAt: Date.now()
    })
    const postAutoState = await worker.request('relay.getState')
    assert.equal(postAutoState.activeContract?.phase, 'gate')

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
    setExecRunnerForTests(
      (command, args, _cwd, _timeoutMs, signal) =>
        new Promise((resolve) => {
          const cmdBase = path.basename(command).toLowerCase()
          if (cmdBase === 'git') {
            resolve({ exitCode: 0, stdout: '', stderr: '' })
            return
          }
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
    const reviewPending = worker.request('relay.runReview', { relayId: validContract.id })
    await new Promise((r) => setTimeout(r, 25))
    const cancelRes = await worker.request('relay.cancelAction')
    assert.equal(cancelRes.ok, true)
    const canceledReviewRes = await reviewPending
    assert.equal(canceledReviewRes.ok, false)
    assert.equal(cancelSignalSeen, true)
    assert.equal(canceledReviewRes.state.lastError, null)
    assert.equal(host.callsOf('agent.launch').length, launchesBeforeCancel)

    const diskParsed = parseRelayMarkdown(readFileSync(path.join(wsDir, relPath), 'utf8'))
    assert.equal(diskParsed.contract?.phase, 'accepted')
    assert.ok(execCalls.length > 0)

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
    setExecRunnerForTests(null)
    setOrcaCliRunnerForTests(null)
    rmSync(wsDir, { recursive: true, force: true })
  }
})
