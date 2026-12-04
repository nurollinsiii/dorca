import { execFile, spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { buildCliEnv, resolveExecutableOnPath } from './harnesses'
import { requireApprovedTestCommand, type TestPolicy } from './test-sandbox'
import type { ExecCommandOutput } from './worker'

function outsideWorkspace(root: string, candidate: string): boolean {
  if (!path.isAbsolute(candidate)) return false
  try {
    return [candidate, realpathSync.native(candidate)].every((entry) => {
      const relative = path.relative(root, entry)
      return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
    })
  } catch {
    return false
  }
}

export function localVerificationInvocation(workspace: string, proposed: string, policy: TestPolicy, gitArgs?: readonly string[]) {
  if (policy.mode !== 'local') throw new Error('Approve local verification for this workspace first.')
  const spec = requireApprovedTestCommand(proposed, policy.command)
  const cwd = realpathSync.native(workspace)
  const cliEnv = buildCliEnv()
  const safePath = (cliEnv.PATH || cliEnv.Path || '').split(path.delimiter)
    .filter((entry) => outsideWorkspace(cwd, entry)).join(path.delimiter)
  const env: NodeJS.ProcessEnv = {
    PATH: safePath,
    HOME: cliEnv.HOME,
    USERPROFILE: cliEnv.USERPROFILE,
    APPDATA: cliEnv.APPDATA,
    LOCALAPPDATA: cliEnv.LOCALAPPDATA,
    SystemRoot: process.env.SystemRoot,
    ComSpec: cliEnv.ComSpec,
    PATHEXT: cliEnv.PATHEXT,
    TMP: cliEnv.TMP,
    TEMP: cliEnv.TEMP,
    TMPDIR: cliEnv.TMPDIR
  }
  const gitOptions = ['-c', 'core.fsmonitor=false', '-c',
    'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), '--no-optional-locks']
  if (!gitArgs && spec.executable.startsWith('./')) {
    const command = realpathSync.native(path.resolve(cwd, spec.executable))
    if (outsideWorkspace(cwd, command) || process.platform === 'win32') {
      throw new Error('Use an installed test runner or invoke the project script through its interpreter.')
    }
    return { command, args: spec.args, cwd, env }
  }
  const name = gitArgs ? 'git' : spec.executable
  const executable = resolveExecutableOnPath(name, env)
  if (!executable || !outsideWorkspace(cwd, executable.command) ||
      !executable.prefixArgs.every((entry) => outsideWorkspace(cwd, entry)) ||
      /\.(?:cmd|bat|ps1)$/i.test(executable.command)) {
    throw new Error(`Install a shell-free ${name} executable outside this workspace and add it to Orca’s PATH.`)
  }
  const args = gitArgs ? [...gitOptions, ...gitArgs] : spec.args
  return { command: executable.command, args: [...executable.prefixArgs, ...args], cwd, env }
}

export async function runLocalVerification(workspace: string, proposed: string, policy: TestPolicy, signal?: AbortSignal, gitArgs?: readonly string[]): Promise<ExecCommandOutput> {
  signal?.throwIfAborted()
  const { command, args, cwd, env } = localVerificationInvocation(workspace, proposed, policy, gitArgs)
  const windows = process.platform === 'win32'
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stopReason: Error | undefined
    const stop = (reason: Error) => {
      if (stopReason) return
      stopReason = reason
      if (!child.pid) return
      if (windows && env.SystemRoot) {
        execFile(path.join(env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
          { windowsHide: true, timeout: 10_000 }, (error) => { if (error) child.kill() })
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
      }
    }
    const abort = () => stop(new Error('Local verification was canceled.'))
    const timer = setTimeout(() => stop(new Error('Local verification timed out.')), 120_000)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let received = 0
    const append = (chunks: Buffer[], chunk: Buffer) => {
      if (stopReason) return
      received += chunk.length
      if (received > 8 * 1024 * 1024) stop(new Error('Local verification exceeded its output limit.'))
      else chunks.push(chunk)
    }
    child.stdout.on('data', (chunk: Buffer) => append(stdout, chunk))
    child.stderr.on('data', (chunk: Buffer) => append(stderr, chunk))
    child.once('error', (error) => { stopReason ??= error })
    child.once('close', (exitCode) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (stopReason) reject(stopReason)
      else if (exitCode === null) reject(new Error('Local verification stopped without an exit code.'))
      else resolve({ exitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() })
    })
  })
}
