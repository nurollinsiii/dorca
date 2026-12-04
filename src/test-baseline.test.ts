import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { compareFailureIds } from './test-baseline'
import { baselineRevision, runBaselineTests } from './test-sandbox'

test('matches failure IDs and only labels an unmatched failure new when the base evidence is complete', () => {
  const base = { fingerprint: '', passed: false, failedTestIds: ['tests.py::existing'], failureListComplete: true }
  const current = ['tests.py::existing', 'tests.py::new']
  const actual = compareFailureIds('a'.repeat(40), current, base)
  assert.match(actual, /Also failing on the base \(1\): tests.py::existing/)
  assert.match(actual, /Failing only on this change \(1\): tests.py::new/)
  assert.match(compareFailureIds('a'.repeat(40), current, { ...base, failureListComplete: false }), /Unclassified/)
})

test('Docker tests the pinned baseline at the normal read-only workspace path', async t => {
  const docker = process.env.AGENT_RELAY_SMOKE_DOCKER
  const image = process.env.AGENT_RELAY_SMOKE_IMAGE
  if (!docker || !image) { t.skip('Requires the configured Docker smoke-test image.'); return }
  const root = mkdtempSync(path.join(tmpdir(), 'dorca-baseline-smoke-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  try {
    chmodSync(root, 0o755)
    git('init', '--quiet', '--template=')
    const script = path.join(root, 'check.cjs')
    writeFileSync(script, [
      "const fs=require('node:fs'), assert=require('node:assert/strict')",
      "assert.equal(process.cwd(), '/workspace'); assert.equal(process.getuid(),65534)",
      "assert.ok(!fs.existsSync('/workspace/current-only')); assert.throws(()=>fs.writeFileSync('/workspace/forbidden','x'))",
      "console.log('verified clean base')"
    ].join('\n'))
    git('add', 'check.cjs')
    git('-c', 'user.name=Dorca test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=', 'commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    writeFileSync(path.join(root, 'current-only'), 'present')
    writeFileSync(script, 'process.exitCode=1')
    const policy = { docker, image, command: 'node check.cjs' }
    assert.equal(await baselineRevision(root, policy), base)
    const result = await runBaselineTests(root, policy, base)
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /verified clean base/)
    const linked = path.join(root, 'linked')
    git('worktree', 'add', '-q', '--detach', linked, base)
    writeFileSync(path.join(linked, 'current-only'), 'present')
    const linkedPolicy = { ...policy, gitCommonDir: path.join(root, '.git') }
    assert.equal(await baselineRevision(linked, linkedPolicy), base)
    const linkedResult = await runBaselineTests(linked, linkedPolicy, base)
    assert.equal(linkedResult.exitCode, 0, linkedResult.stderr)
    assert.match(linkedResult.stdout, /verified clean base/)
    assert.equal(git('rev-parse', 'HEAD'), base)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
