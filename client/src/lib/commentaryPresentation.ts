import type { CommentaryRecord } from '../types/match'

export type CommentaryDisplay =
  | { kind: 'fallback'; text: string }
  | { kind: 'ai'; text: string; credentialLabel: string | null }
  | { kind: 'pending' }
  | { kind: 'unavailable' }

export function resolveCommentaryDisplay(
  entry: CommentaryRecord | undefined,
): CommentaryDisplay {
  if ((entry?.isFallback || entry?.status === 'failed') && entry.fallbackText) {
    return { kind: 'fallback', text: entry.fallbackText }
  }
  if (entry?.status === 'completed' && entry.text) {
    return {
      kind: 'ai',
      text: entry.text,
      credentialLabel: entry.credentialLabel ?? null,
    }
  }
  if (entry?.status === 'pending' || entry?.status === 'processing') {
    return { kind: 'pending' }
  }
  return { kind: 'unavailable' }
}
