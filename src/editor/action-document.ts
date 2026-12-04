import type { RelayContractActionInput } from '../protocol'
import { serializeRelayMarkdown, type RelayContract } from '../relay-format'

// Orca's shared frame lane allows 65 KiB. Leave room for action arguments and the RPC envelope.
export async function editorActionDocument(
  markdown: string, saved: RelayContract | null, actionArgs: Record<string, unknown>
): Promise<Pick<RelayContractActionInput, 'rawMarkdown' | 'editorDocument'>> {
  const encoder = new TextEncoder()
  const budget = 60 * 1024 - encoder.encode(JSON.stringify(actionArgs)).length
  if (encoder.encode(markdown).length <= budget) return { rawMarkdown: markdown }

  const normalized = markdown.replace(/\r\n/g, '\n')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(normalized)))
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  if (!saved) return { editorDocument: { sha256 } }

  // Large saved files need only the digest. For a dirty tab send the edited span.
  const base = serializeRelayMarkdown(saved)
  let start = 0
  while (start < base.length && start < normalized.length && base[start] === normalized[start]) start++
  if (start === base.length && start === normalized.length) return { editorDocument: { sha256 } }
  let tail = 0
  while (tail < base.length - start && tail < normalized.length - start &&
    base[base.length - tail - 1] === normalized[normalized.length - tail - 1]) tail++
  const text = normalized.slice(start, normalized.length - tail)
  if (encoder.encode(text).length > budget) return { editorDocument: { sha256 } }
  return { editorDocument: { sha256, edit: { start, end: base.length - tail, text } } }
}
