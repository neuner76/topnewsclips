// Recipient validation for the digest send. Resend's batch endpoint validates
// every `to` atomically — one malformed address 422s the WHOLE batch — so a single
// junk subscriber email silently blocked all delivery for two days (Dec 1-2 2026).
// Validating here lets the send route drop + surface bad addresses and still send
// to everyone else. Accepted forms mirror Resend: `email@example.com` or
// `Name <email@example.com>`.

const PLAIN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const NAMED = /^.+<\s*[^\s@]+@[^\s@]+\.[^\s@]+\s*>$/

// Returns the trimmed address if it's a form Resend will accept, else null.
// Trims surrounding whitespace (Resend does not, so an otherwise-good address with
// a stray space still delivers) but rejects anything with an internal space,
// comma, missing @, or missing TLD.
export function normalizeRecipient(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v) return null
  if (PLAIN.test(v) || NAMED.test(v)) return v
  return null
}

export interface RecipientPartition<T> {
  valid: Array<{ subscriber: T; email: string }>
  invalidIds: string[]
  invalidCount: number
}

// Split subscribers into those with a sendable address (carrying the normalized
// email to use as `to`) and those to skip. Invalid rows are reported by id only —
// never the raw address — so they can be logged and cleaned up without leaking PII.
export function partitionRecipients<T extends { id: string; email?: string | null }>(
  subscribers: T[],
): RecipientPartition<T> {
  const valid: Array<{ subscriber: T; email: string }> = []
  const invalidIds: string[] = []
  for (const subscriber of subscribers) {
    const email = normalizeRecipient(subscriber.email)
    if (email) valid.push({ subscriber, email })
    else invalidIds.push(subscriber.id)
  }
  return { valid, invalidIds, invalidCount: invalidIds.length }
}
