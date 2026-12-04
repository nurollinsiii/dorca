import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { parseTestCommandSpec } from './security'
import { wslWorkspace } from './wsl-harness'
import type { ExecCommandOutput } from './worker'

const execute = promisify(execFile)

export interface TestPolicy {
  docker: string
  image: string
  command: string
  gitCommonDir?: string
  testTimeoutMinutes?: number
  mode?: 'docker' | 'local'
}

type GitRequest = readonly string[] | { evidencePaths: readonly string[] }
type BaselineStage =
  | { step: 'revision' }
  | { step: 'initialize' | 'test'; volume: string }
  | { step: 'checkout'; volume: string; commit: string }

const baselineRevisionScript = `set -eu
revision() { git -c safe.directory=/workspace -c core.fsmonitor=false -c core.hooksPath=/dev/null --no-optional-locks "$@"; }
head=$(revision rev-parse --verify HEAD)
base=$(revision merge-base HEAD refs/remotes/origin/HEAD 2>/dev/null || true)
if [ -n "$base" ] && [ "$base" != "$head" ]; then
  echo "$base"
elif [ -n "$(revision status --porcelain --untracked-files=normal -- . ':(exclude)*.relay.md' ':(exclude).orca/**')" ]; then
  echo "$head"
else
  revision rev-parse --verify 'HEAD^1^{commit}'
fi`

// Fetch a pinned Git tree into a fresh Docker volume. The original worktree and approved
// main Git metadata are read-only here and are absent from the subsequent test container.
const baselineCheckoutScript = `set -eu
repo=$(git -c safe.directory=/workspace rev-parse --path-format=absolute --git-common-dir)
cd /baseline
unset GIT_DIR GIT_WORK_TREE
git config --global --add safe.directory "$repo"
git init -q --template= /baseline
git -C /baseline -c safe.directory=/baseline -c core.hooksPath=/dev/null fetch -q --no-tags --depth=1 "$repo" "$1"
git -C /baseline -c safe.directory=/baseline -c core.hooksPath=/dev/null checkout -q --detach "$1"`

// A Linux Git client records both ends of a linked worktree in its own path namespace.
// The backlink can be in the distro even when the main repository is on a Windows drive.
export function resolveWorktreeGitPath(workspace: string, parent: string, reference: string): string {
  if (process.platform !== 'win32' || !reference.startsWith('/') || reference.startsWith('//') || !wslWorkspace(workspace)) {
    return path.resolve(parent, reference)
  }
  if (/[\\:\x00-\x1f]/.test(reference)) throw new Error('Invalid Linux path in worktree Git metadata.')
  const linux = path.posix.normalize(reference)
  const drive = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(linux)
  if (drive) return path.win32.join(drive[1].toUpperCase() + ':\\', drive[2] || '')
  const unc = workspace.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\')
  return path.win32.join(path.win32.parse(unc).root, linux.slice(1))
}

export const GIT_EVIDENCE_STATUS_FLAGS = ['--short', '--no-renames', '--untracked-files=all', '--ignore-submodules=all']
export const GIT_EVIDENCE_DIFF_FLAGS = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all']
export const GIT_EVIDENCE_NOISE_PATHS = [
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'composer.lock',
  'Cargo.lock', 'poetry.lock', 'uv.lock', 'dist/**'
].map(name => ':(exclude)' + name)

export function requireApprovedTestCommand(proposed: string, approvedCommand: string) {
  const parsed = parseTestCommandSpec(proposed)
  if (!parsed.ok) throw new Error(parsed.error)
  const approved = parseTestCommandSpec(approvedCommand)
  if (!approved.ok || parsed.spec.display !== approved.spec.display) {
    throw new Error('Approve the contract test command in Dorca’s Verification & Review panel or plugin settings.')
  }
  return parsed.spec
}

// All options are passed as arguments. The script is a fixed batch of read-only Git calls.
const gitEvidenceScript = `set -eu
evidence() {
  git -c safe.directory=/workspace -c core.fsmonitor=false -c core.hooksPath=/dev/null --no-optional-locks "$@"
}
diff_evidence() {
  evidence diff ${GIT_EVIDENCE_DIFF_FLAGS.join(' ')} "$@" ${GIT_EVIDENCE_NOISE_PATHS.map(spec => "'" + spec + "'").join(' ')}
}
evidence status ${GIT_EVIDENCE_STATUS_FLAGS.join(' ')} "$@"
printf '\\0'
diff_evidence --stat "$@"
printf '\\0'
diff_evidence "$@"
printf '\\0'
diff_evidence --cached "$@"
`

export function sandboxInvocation(workspace: string, proposed: string, policy: TestPolicy, name: string, gitArgs?: GitRequest, baseline?: BaselineStage): { docker: string; args: string[] } {
  const parsed = requireApprovedTestCommand(proposed, policy.command)
  if (!/^sha256:[a-f0-9]{64}$/.test(policy.image) || !path.isAbsolute(policy.docker) ||
      (process.platform === 'win32' && path.extname(policy.docker).toLowerCase() !== '.exe')) {
    throw new Error('Configure an absolute Docker CLI executable and a local sha256 image ID in Dorca settings.')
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
  const gitOptions = ['-c', 'safe.directory=/workspace', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-optional-locks']
  const baselineGit = baseline?.step === 'revision' || baseline?.step === 'checkout'
  if ((gitArgs || baselineGit) && lstatSync(path.join(source, '.git')).isFile()) {
    const common = policy.gitCommonDir && realpathSync.native(policy.gitCommonDir)
    if (!common || !path.isAbsolute(policy.gitCommonDir!) || /[",\r\n]/.test(common)) {
      throw new Error('For a linked worktree, approve the main repository Git directory in plugin settings.')
    }
    const entry = readFileSync(path.join(source, '.git'), 'utf8').trim()
    const admin = resolveWorktreeGitPath(source, source, entry.replace(/^gitdir: /, ''))
    const id = path.basename(admin)
    if (!entry.startsWith('gitdir: ') || !/^[a-zA-Z0-9._-]+$/.test(id) || id === '.' || id === '..' ||
        path.relative(path.join(common, 'worktrees', id), realpathSync.native(admin)) !== '') {
      throw new Error('The worktree Git directory is outside the approved repository metadata.')
    }
    const backref = readFileSync(path.join(admin, 'gitdir'), 'utf8').trim()
    if (path.relative(path.join(source, '.git'), resolveWorktreeGitPath(source, admin, backref)) !== '') {
      throw new Error('The approved Git metadata does not identify this worktree.')
    }
    extraMount.push('--mount', 'type=bind,source=' + common + ',target=/relay-git,readonly,bind-recursive=disabled')
    gitOptions.push('--git-dir=/relay-git/worktrees/' + id, '--work-tree=/workspace')
    if (baselineGit || (gitArgs && 'evidencePaths' in gitArgs)) {
      extraMount.push('--env', 'GIT_DIR=/relay-git/worktrees/' + id, '--env', 'GIT_WORK_TREE=/workspace')
    }
  }
  const sourceMount = 'type=bind,source=' + source + ',target=/workspace,readonly,bind-recursive=disabled'
  let mount = sourceMount
  let user = '--user=65534:65534'
  let invocation = !gitArgs ? [parsed.executable, policy.image, ...parsed.args]
    : 'evidencePaths' in gitArgs ? ['/bin/sh', policy.image, '-c', gitEvidenceScript, 'dorca-git', ...gitArgs.evidencePaths]
      : ['git', policy.image, ...gitOptions, ...gitArgs]
  if (baseline?.step === 'revision') {
    invocation = ['/bin/sh', policy.image, '-c', baselineRevisionScript]
  } else if (baseline) {
    if (!/^dorca-baseline-[a-f0-9-]{36}$/.test(baseline.volume)) throw new Error('Invalid baseline volume.')
    const volume = 'type=volume,volume-nocopy,source=' + baseline.volume
    if (baseline.step === 'initialize') {
      // The empty volume starts out owned by root. Only this fixed chmod sees it as root;
      // no host files are mounted during initialization.
      mount = volume + ',target=/baseline'
      user = '--user=0:0'
      invocation = ['chmod', policy.image, '0777', '/baseline']
    } else if (baseline.step === 'checkout') {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseline.commit)) throw new Error('Invalid baseline commit.')
      extraMount.push('--mount', volume + ',target=/baseline')
      invocation = ['/bin/sh', policy.image, '-c', baselineCheckoutScript, 'dorca-baseline', baseline.commit]
    } else {
      mount = volume + ',target=/workspace,readonly'
    }
  }
  const args = [
    'run', '--rm', '--pull=never', '--name', name, '--network=none', '--read-only',
    '--cap-drop=ALL', '--security-opt=no-new-privileges', user,
    '--pids-limit=128', '--memory=1g', '--cpus=2', '--ipc=private',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m', '--env', 'HOME=/tmp',
    '--mount', mount,
    ...extraMount, '--workdir', '/workspace', '--entrypoint', ...invocation
  ]
  return { docker: cli, args }
}

export async function runIsolatedTests(workspace: string, proposed: string, policy: TestPolicy, signal?: AbortSignal): Promise<ExecCommandOutput> {
  return runIsolatedCommand(workspace, proposed, policy, signal)
}

export async function runIsolatedCommand(workspace: string, proposed: string, policy: TestPolicy, signal?: AbortSignal, gitArgs?: GitRequest): Promise<ExecCommandOutput> {
  return runSandboxStage(workspace, proposed, policy, signal, gitArgs)
}

export async function baselineRevision(workspace: string, policy: TestPolicy, signal?: AbortSignal): Promise<string> {
  const result = await runSandboxStage(workspace, policy.command, policy, signal, undefined, { step: 'revision' })
  const revision = result.stdout.trim()
  if (result.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) {
    throw new Error('Git could not identify a base commit.')
  }
  return revision
}

export async function runBaselineTests(workspace: string, policy: TestPolicy, commit: string, signal?: AbortSignal): Promise<ExecCommandOutput> {
  const volume = 'dorca-baseline-' + randomUUID()
  const { docker } = sandboxInvocation(workspace, policy.command, policy, volume)
  try {
    for (const step of ['initialize', 'checkout'] as const) {
      const baseline: BaselineStage = step === 'initialize' ? { step, volume } : { step, volume, commit }
      const setup = await runSandboxStage(workspace, policy.command, policy, signal, undefined, baseline)
      if (setup.exitCode !== 0) throw new Error('Baseline checkout failed: ' + setup.stderr)
    }
    return await runSandboxStage(workspace, policy.command, policy, signal, undefined, { step: 'test', volume })
  } finally {
    const config = mkdtempSync(path.join(os.tmpdir(), 'relay-docker-'))
    try {
      await execute(docker, dockerArgs(config, ['volume', 'rm', '-f', volume]), dockerOptions(config, docker))
    } finally {
      rmSync(config, { recursive: true, force: true })
    }
  }
}

function dockerArgs(config: string, args: string[]): string[] {
  const endpoint = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock'
  return ['--config', config, '--host', endpoint, ...args]
}

function dockerOptions(config: string, docker: string) {
  return {
    cwd: config, windowsHide: true, encoding: 'utf8' as const, maxBuffer: 8 * 1024 * 1024, timeout: 10_000,
    env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(docker) }
  }
}

async function runSandboxStage(workspace: string, proposed: string, policy: TestPolicy, signal?: AbortSignal,
  gitArgs?: GitRequest, baseline?: BaselineStage): Promise<ExecCommandOutput> {
  const name = 'agent-relay-' + randomUUID()
  const { docker, args } = sandboxInvocation(workspace, proposed, policy, name, gitArgs, baseline)
  const config = mkdtempSync(path.join(os.tmpdir(), 'relay-docker-'))
  const options = dockerOptions(config, docker)
  try {
    const minutes = gitArgs || (baseline && baseline.step !== 'test') ? 2 : policy.testTimeoutMinutes ?? 2
    const timeout = [2, 5, 15, 30].includes(minutes) ? minutes * 60_000 : 120_000
    const result = await execute(docker, dockerArgs(config, args), { ...options, timeout, signal })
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
      await execute(docker, dockerArgs(config, ['rm', '-f', name]), { ...options, timeout: 10_000 }).catch((error) => {
        if (!/No such container/i.test(String(error.stderr))) throw error
      })
    } finally {
      rmSync(config, { recursive: true, force: true })
    }
  }
}
