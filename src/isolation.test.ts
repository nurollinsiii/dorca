import { assert } from 'orca/testing'
import { test } from 'node:test'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { workspaceFile } from './workspace-files'
import { runIsolatedTests, sandboxInvocation } from './test-sandbox'

test('file broker preserves ordinary contracts and refuses linked files and directories', () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'relay-file-test-'))
  const root = path.join(fixture, 'project')
  const other = path.join(fixture, 'other')
  try {
    mkdirSync(root)
    mkdirSync(other)
    workspaceFile(root, 'docs/task.relay.md', 'create', 'before')
    workspaceFile(root, 'docs/task.relay.md', 'create', 'duplicate')
    assert.equal(workspaceFile(root, 'docs/task.relay.md', 'read'), 'before')
    workspaceFile(root, 'docs/task.relay.md', 'write', 'after')
    assert.equal(workspaceFile(root, 'docs/task.relay.md', 'read'), 'after')
    const marker = path.join(other, 'marker')
    writeFileSync(marker, 'fixture')
    linkSync(marker, path.join(root, 'linked.relay.md'))
    symlinkSync(other, path.join(root, '.orca'), process.platform === 'win32' ? 'junction' : 'dir')
    for (const action of ['write', 'read', 'remove', 'create'] as const) {
      assert.throws(() => workspaceFile(root, 'linked.relay.md', action, 'unused'))
      assert.throws(() => workspaceFile(root, '.orca/relay/data.turn.md', action, 'unused'))
    }
    assert.equal(readFileSync(marker, 'utf8'), 'fixture')
    assert.equal(existsSync(path.join(other, 'relay')), false)
    workspaceFile(root, 'docs/task.relay.md', 'remove')
    assert.equal(existsSync(path.join(root, 'docs/task.relay.md')), false)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('verification requires local policy and constructs a restricted offline container', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'relay-policy-test-'))
  const policy = { docker: process.execPath, command: 'npm test', image: 'sha256:' + 'a'.repeat(64) }
  try {
    assert.throws(() => sandboxInvocation(root, 'npm install', policy, 'fixture'))
    assert.throws(() => sandboxInvocation(root, 'npm test', { ...policy, image: 'latest' }, 'fixture'))
    assert.throws(() => sandboxInvocation(root, 'npm test', { ...policy, docker: 'docker' }, 'fixture'))
    const { args } = sandboxInvocation(root, 'npm test', policy, 'fixture')
    for (const flag of ['--network=none', '--read-only', '--cap-drop=ALL', '--pull=never',
      '--user=65534:65534', '--security-opt=no-new-privileges']) assert.ok(args.includes(flag))
    assert.ok(args.some(arg => arg.endsWith('target=/workspace,readonly,bind-recursive=disabled')))
    assert.deepEqual(args.slice(-3), ['npm', policy.image, 'test'])
    assert.deepEqual(args.filter((_, index) => args[index - 1] === '--env'), ['HOME=/tmp'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('live Docker verification with a prepared Node and Git image', async (t) => {
  const docker = process.env.AGENT_RELAY_SMOKE_DOCKER
  const image = process.env.AGENT_RELAY_SMOKE_IMAGE
  if (!docker || !image) {
    t.skip('Requires a local Linux Docker engine and an explicitly selected Node and Git image ID.')
    return
  }
  const root = mkdtempSync(path.join(os.tmpdir(), 'relay-engine-test-'))
  try {
    chmodSync(root, 0o755)
    writeFileSync(path.join(root, 'verify.cjs'), [
      "const assert = require('node:assert/strict')",
      "const fs = require('node:fs')",
      "const os = require('node:os')",
      "assert.equal(process.getuid(), 65534)",
      "assert.equal(process.env.HOME, '/tmp')",
      "assert.ok(Object.values(os.networkInterfaces()).flat().every(net => net.internal))",
      "assert.throws(() => fs.writeFileSync('/workspace/marker', 'test'))",
      "fs.writeFileSync('/tmp/marker', 'test')"
    ].join('\n'))
    const policy = { docker, image, command: 'node verify.cjs' }
    const result = await runIsolatedTests(root, policy.command, policy)
    assert.equal(result.exitCode, 0, result.stderr)
    assert.equal(existsSync(path.join(root, 'marker')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('linked Git metadata requires an approved common directory and is mounted only for Git', () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'relay-worktree-test-'))
  try {
    const root = path.join(fixture, 'checkout')
    const common = path.join(fixture, 'main.git')
    const admin = path.join(common, 'worktrees', 'feature')
    mkdirSync(root)
    mkdirSync(admin, { recursive: true })
    writeFileSync(path.join(root, '.git'), 'gitdir: ' + admin)
    writeFileSync(path.join(admin, 'gitdir'), path.join(root, '.git'))
    const policy = { docker: process.execPath, command: 'npm test', image: 'sha256:' + 'a'.repeat(64) }
    assert.throws(() => sandboxInvocation(root, 'npm test', policy, 'fixture', ['status']))
    const approved = { ...policy, gitCommonDir: common }
    const args = sandboxInvocation(root, 'npm test', approved, 'fixture', ['status']).args
    assert.ok(args.some(arg => arg.includes('target=/relay-git,readonly')))
    assert.ok(args.includes('--git-dir=/relay-git/worktrees/feature'))
    const testArgs = sandboxInvocation(root, 'npm test', approved, 'fixture').args
    assert.equal(testArgs.some(arg => arg.includes('/relay-git')), false)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
