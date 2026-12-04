import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ResolvedExecutable } from './harnesses'
import type { HarnessId } from './security'

const execFileAsync = promisify(execFile)
const locations = new Map<string, { expires: number; binary: Promise<string | null> }>()

export function wslWorkspace(workspace: string) {
  const unc = workspace.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\')
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i.exec(unc)
  if (!match || match[1].startsWith('-') || /[\x00-\x1f]/.test(match[1])) return null
  return { distro: match[1], directory: '/' + (match[2] ?? '').replaceAll('\\', '/') }
}

async function findGuestBinary(launcher: string, distro: string, name: 'agy' | 'codex'): Promise<string | null> {
  // Resolve from the guest user's home and PATH, independently of the project directory.
  const { stdout } = await execFileAsync(launcher, [
    '--distribution', distro, '--cd', '/', '--exec', '/bin/sh', '-c',
    'PATH="$HOME/.local/bin:$PATH"; command -v "$1" || :', 'sh', name
  ], { windowsHide: true, timeout: 10_000 })
  const binary = stdout.trim()
  return binary.startsWith('/') && !/[\r\n\0]/.test(binary) ? binary : null
}

export async function resolveWslHarness(workspace: string | null | undefined, harness: HarnessId): Promise<ResolvedExecutable | undefined> {
  if (process.platform !== 'win32' || !workspace) return
  if (harness !== 'antigravity' && harness !== 'codex') return
  const target = wslWorkspace(workspace)
  if (!target) return
  const name = harness === 'antigravity' ? 'agy' : 'codex'
  const launcher = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe')
  const key = `${target.distro.toLowerCase()}:${name}`
  let cached = locations.get(key)
  if (!cached || Date.now() >= cached.expires) {
    // If the distro or its CLI is unavailable, keep the existing Windows installation usable.
    cached = { expires: Date.now() + 60_000, binary: findGuestBinary(launcher, target.distro, name).catch(() => null) }
    locations.set(key, cached)
  }
  const binary = await cached.binary
  if (!binary) return
  return {
    command: launcher,
    prefixArgs: ['--distribution', target.distro, '--cd', target.directory, '--exec', binary],
    rawPath: path.win32.join('\\\\wsl.localhost', target.distro, binary)
  }
}
