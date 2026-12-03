import { describe, expect, it } from 'vitest'
import { tallyResendBatch } from './send-result'

// Resend's SDK returns API failures in the response object ({ data, error })
// rather than throwing, so a batch Resend REJECTED still resolves. The send route
// used to `await resend.batch.send(...)` and discard the result, counting every
// non-throwing call as delivered — so a silent provider failure (unverified
// domain, quota, DMARC) reported "sent: 20, errors: []" while nothing landed
// (observed early Dec 2026). This helper reads the result so a rejected batch
// counts as zero sent and surfaces the provider's message.
describe('tallyResendBatch', () => {
  it('counts the whole batch as sent when the result has data and no error', () => {
    expect(tallyResendBatch({ data: { data: [{ id: 'a' }, { id: 'b' }] }, error: null }, 2))
      .toEqual({ sentDelta: 2, error: null })
  })

  it('counts nothing and surfaces the message when Resend returns an error object (not thrown)', () => {
    const r = tallyResendBatch({ data: null, error: { message: 'The topnewsclips.com domain is not verified', name: 'validation_error' } }, 20)
    expect(r.sentDelta).toBe(0)
    expect(r.error).toBe('The topnewsclips.com domain is not verified')
  })

  it('falls back to the error name when no message is present', () => {
    expect(tallyResendBatch({ data: null, error: { name: 'rate_limit_exceeded' } }, 20))
      .toEqual({ sentDelta: 0, error: 'rate_limit_exceeded' })
  })

  it('treats a null/undefined result as a failed batch (sends nothing)', () => {
    expect(tallyResendBatch(null, 20)).toEqual({ sentDelta: 0, error: 'no response from email provider' })
    expect(tallyResendBatch(undefined, 20)).toEqual({ sentDelta: 0, error: 'no response from email provider' })
  })

  it('does not count a batch as sent when the error object is present but empty-ish', () => {
    const r = tallyResendBatch({ data: null, error: {} }, 20)
    expect(r.sentDelta).toBe(0)
    expect(r.error).toBe('email provider error')
  })
})
