// Recipient validation for the digest send. Resend's batch endpoint validates
// every `to` atomically — one malformed address 422s the WHOLE batch — so a single
// junk subscriber email silently blocked all delivery for two days (Dec 1-2 2026).
// Validating here lets the send route drop + surface bad addresses and still send
// to everyone else. Accepted forms mirror Resend: `email@example.com` or
// `Name <email@example.com>`.

const LOCAL_CHARS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/
const DOMAIN_CHARS = /^[A-Za-z0-9.-]+$/

// Is the bare address (no display name) one Resend will accept? Resend enforces
// RFC rules our first pass missed — dots are legal but `..` and dot-edges are not —
// so a junk signup like g.r.eg.ory..b.ro.w.n.le.e@gmail.com slipped through and
// 422'd the whole batch (Dec 3 2026). This mirrors Resend closely enough to skip
// exactly those addresses while passing every real one.
function isSendableAddress(addr: string): boolean {
  if (!addr || /\s/.test(addr)) return false
  const parts = addr.split('@')
  if (parts.length !== 2) return false
  const [local, domain] = parts
  if (!local || !LOCAL_CHARS.test(local)) return false
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false
  if (!domain || !DOMAIN_CHARS.test(domain)) return false
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  if (labels.some(l => l === '' || l.startsWith('-') || l.endsWith('-'))) return false
  return /^[A-Za-z]{2,}$/.test(labels[labels.length - 1]) // real alphabetic TLD
}

// Returns the trimmed recipient if it's a form Resend will accept, else null.
// Trims surrounding whitespace (Resend does not, so an otherwise-good address with
// a stray space still delivers). Accepts `email@example.com` or `Name <email@example.com>`.
export function normalizeRecipient(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v) return null
  const named = v.match(/^.+<([^<>]+)>$/)
  const addr = named ? named[1].trim() : v
  return isSendableAddress(addr) ? v : null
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
