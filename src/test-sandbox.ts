import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { parseTestCommandSpec } from './security'
import type { ExecCommandOutput } from './worker'

const execute = promisify(execFile)

export interface TestPolicy {
  docker: string
  image: string
  command: string
  gitCommonDir?: string
}

export function sandboxInvocation(workspace: string, proposed: string, policy: TestPolicy, name: string, gitArgs?: readonly string[]): { docker: string; args: string[] } {
  const parsed = parseTestCommandSpec(proposed)
  const approved = parseTestCommandSpec(policy.command)
  if (!parsed.ok || !approved.ok || parsed.spec.display !== approved.spec.display) {
    throw new Error('The contract test command must match the command approved in Agent Relay settings.')
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(policy.image) || !path.isAbsolute(policy.docker) ||
      (process.platform === 'win32' && path.extname(policy.docker).toLowerCase() !== '.exe')) {
    throw new Error('Configure an absolute Docker CLI executable and a local sha256 image ID in Agent Relay settings.')
  }
  const source = realpathSync.native(workspace)
  const cli = realpathSync.native(policy.docker)
  for (const candidate of [policy.docker, cli]) {
    const relative = path.relative(source, candidate)
    if (!(relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))) {
      throw new Error('The Docker executable must be installed outside the workspace.')
    }
  }
  if (/[",\r\n]/.test(source)) throw new Error('Workspace path cannot be represented safely as a Docker mount.')
  const extraMount: string[] = []
  const gitOptions = ['-c', 'safe.directory=/workspace', '-c', 'core.fsmonitor=false', '--no-optional-locks']
  if (gitArgs && lstatSync(path.join(source, '.git')).isFile()) {
    const common = policy.gitCommonDir && realpathSync.native(policy.gitCommonDir)
    if (!common || !path.isAbsolute(policy.gitCommonDir!) || /[",\r\n]/.test(common)) {
      throw new Error('For a linked worktree, approve the main repository Git directory in plugin settings.')
    }
    const entry = readFileSync(path.join(source, '.git'), 'utf8').trim()
    const admin = path.resolve(source, entry.replace(/^gitdir: /, ''))
    const id = path.basename(admin)
    if (!entry.startsWith('gitdir: ') || !/^[a-zA-Z0-9._-]+$/.test(id) || id === '.' || id === '..' ||
        path.relative(path.join(common, 'worktrees', id), realpathSync.native(admin)) !== '') {
      throw new Error('The worktree Git directory is outside the approved repository metadata.')
    }
    const backref = readFileSync(path.join(admin, 'gitdir'), 'utf8').trim()
    if (path.relative(path.join(source, '.git'), path.resolve(admin, backref)) !== '') {
      throw new Error('The approved Git metadata does not identify this worktree.')
    }
    extraMount.push('--mount', 'type=bind,source=' + common + ',target=/relay-git,readonly,bind-recursive=disabled')
    gitOptions.push('--git-dir=/relay-git/worktrees/' + id, '--work-tree=/workspace')
  }
  const invocation = gitArgs ? ['git', policy.image, ...gitOptions, ...gitArgs]
    : [parsed.spec.executable, policy.image, ...parsed.spec.args]
  const args = [
    'run', '--rm', '--pull=never', '--name', name, '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
    '--pids-limit=128', '--memory=1g', '--cpus=2', '--ipc=private',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--env', 'HOME=/tmp',
    '--mount', 'type=bind,source=' + source + ',target=/workspace,readonly,bind-recursive=disabled',
    ...extraMount, '--workdir', '/workspace', '--entrypoint', ...invocation
  ]
  return { docker: cli, args }
}

export async function runIsolatedTests(workspace: string, proposed: string, policy: TestPolicy, signal?: AbortSignal): Promise<ExecCommandOutput> {
  return runIsolatedCommand(workspace, proposed, policy, signal)
}

export async function runIsolatedCommand(workspace: string, proposed: string, policy: TestPolicy, signal?: AbortSignal, gitArgs?: readonly string[]): Promise<ExecCommandOutput> {
  const name = 'agent-relay-' + randomUUID()
  const { docker, args } = sandboxInvocation(workspace, proposed, policy, name, gitArgs)
  const config = mkdtempSync(path.join(os.tmpdir(), 'relay-docker-'))
  const endpoint = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock'
  const prefix = ['--config', config, '--host', endpoint]
  const options = {
    cwd: config, windowsHide: true, encoding: 'utf8' as const, maxBuffer: 8 * 1024 * 1024,
    env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(docker) }
  }
  try {
    const result = await execute(docker, [...prefix, ...args], { ...options, timeout: 120_000, signal })
    return { exitCode: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (err) {
    const error = err as Error & { code?: number | string; stdout?: string; stderr?: string; killed?: boolean }
    if (signal?.aborted || error.killed || typeof error.code !== 'number' || error.code >= 125 && error.code <= 127) {
      throw new Error('Isolated verification could not complete: ' + (error.stderr || error.message))
    }
    return { exitCode: error.code, stdout: error.stdout || '', stderr: error.stderr || '' }
  } finally {
    // Killing the Docker client does not guarantee its container stopped.
    try {
      await execute(docker, [...prefix, 'rm', '-f', name], { ...options, timeout: 10_000 }).catch((error) => {
        if (!/No such container/i.test(String(error.stderr))) throw error
      })
    } finally {
      rmSync(config, { recursive: true, force: true })
    }
  }
}
