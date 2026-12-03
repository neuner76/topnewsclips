import { describe, expect, it } from 'vitest'
import { normalizeRecipient, partitionRecipients } from './recipients'

// Resend's batch endpoint validates ALL recipients atomically — one malformed
// `to` 422s the whole batch, so a single bad subscriber email blocked every send
// for two days (Dec 1–2 2026). These helpers let the send route drop + surface
// invalid addresses so the rest still go out and one junk signup can't take down
// the briefing. Accepted forms mirror Resend: `email@example.com` or `Name <email@example.com>`.
describe('normalizeRecipient', () => {
  it('returns a plain valid address unchanged', () => {
    expect(normalizeRecipient('person@example.com')).toBe('person@example.com')
  })

  it('trims surrounding whitespace (Resend does not) and returns the clean address', () => {
    expect(normalizeRecipient('  person@example.com \n')).toBe('person@example.com')
  })

  it('accepts the "Name <email>" form', () => {
    expect(normalizeRecipient('Jane Doe <jane@example.com>')).toBe('Jane Doe <jane@example.com>')
  })

  it('rejects empty, whitespace-only, null, and undefined', () => {
    expect(normalizeRecipient('')).toBeNull()
    expect(normalizeRecipient('   ')).toBeNull()
    expect(normalizeRecipient(null)).toBeNull()
    expect(normalizeRecipient(undefined)).toBeNull()
  })

  it('rejects addresses Resend would 422: missing @, missing TLD, internal space, comma, bare name', () => {
    expect(normalizeRecipient('not-an-email')).toBeNull()
    expect(normalizeRecipient('person@localhost')).toBeNull()
    expect(normalizeRecipient('first last@example.com')).toBeNull()
    expect(normalizeRecipient('a@example.com, b@example.com')).toBeNull()
    expect(normalizeRecipient('Jane Doe')).toBeNull()
  })

  it('rejects a non-string', () => {
    expect(normalizeRecipient(42 as unknown as string)).toBeNull()
  })

  // Resend enforces RFC rules our first regex missed — a real junk signup,
  // g.r.eg.ory..b.ro.w.n.le.e@gmail.com, passed the lenient check and 422'd the
  // whole batch (Dec 3 2026). Dots are legal, but `..` and dot-edges are not.
  it('rejects consecutive dots (the Dec-3 junk signup) and dot-edges in the local part', () => {
    expect(normalizeRecipient('g.r.eg.ory..b.ro.w.n.le.e@gmail.com')).toBeNull()
    expect(normalizeRecipient('foo..bar@gmail.com')).toBeNull()
    expect(normalizeRecipient('.foo@gmail.com')).toBeNull()
    expect(normalizeRecipient('foo.@gmail.com')).toBeNull()
  })

  it('rejects malformed domains (consecutive dots, leading/trailing dot or hyphen, numeric TLD)', () => {
    expect(normalizeRecipient('foo@gmail..com')).toBeNull()
    expect(normalizeRecipient('foo@.gmail.com')).toBeNull()
    expect(normalizeRecipient('foo@gmail.com.')).toBeNull()
    expect(normalizeRecipient('foo@-gmail.com')).toBeNull()
    expect(normalizeRecipient('foo@gmail.c0m')).toBeNull()
  })

  it('still accepts ordinary dotted addresses, plus-tags, and multi-label institutional domains', () => {
    expect(normalizeRecipient('first.last@gmail.com')).toBe('first.last@gmail.com')
    expect(normalizeRecipient('foo+digest@gmail.com')).toBe('foo+digest@gmail.com')
    expect(normalizeRecipient('jas@bps.k12.mt.us')).toBe('jas@bps.k12.mt.us')
  })
})

describe('partitionRecipients', () => {
  const subs = [
    { id: '1', email: 'a@example.com' },
    { id: '2', email: '  b@example.com ' },   // valid after trim
    { id: '3', email: 'broken-email' },        // invalid
    { id: '4', email: null },                  // invalid
    { id: '5', email: 'c@example.com' },
  ]

  it('splits valid from invalid, normalizing the valid emails and preserving order', () => {
    const p = partitionRecipients(subs)
    expect(p.valid.map(v => v.email)).toEqual(['a@example.com', 'b@example.com', 'c@example.com'])
    expect(p.valid.map(v => v.subscriber.id)).toEqual(['1', '2', '5'])
  })

  it('reports invalid rows by id only (never the address), for safe logging', () => {
    const p = partitionRecipients(subs)
    expect(p.invalidIds).toEqual(['3', '4'])
    expect(p.invalidCount).toBe(2)
  })

  it('handles an all-valid list with no invalids', () => {
    const p = partitionRecipients([{ id: '1', email: 'a@example.com' }])
    expect(p.valid).toHaveLength(1)
    expect(p.invalidIds).toEqual([])
  })
})
