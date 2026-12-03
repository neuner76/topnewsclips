// Resend's SDK reports API failures in the response object ({ data, error })
// instead of throwing, so a batch that Resend rejected still resolves. Reading
// the result here keeps a rejected batch from being counted as delivered.

export interface ResendBatchResult {
  data?: unknown
  error?: { message?: string; name?: string } | null
}

export interface BatchTally {
  sentDelta: number
  error: string | null
}

// Decide how many of a batch actually went out and whether it failed.
//   - present `error`      → nothing sent; surface message (or name) for the log
//   - null/undefined result → nothing sent; the provider gave us no response
//   - otherwise            → the whole batch was accepted
export function tallyResendBatch(
  result: ResendBatchResult | null | undefined,
  batchSize: number,
): BatchTally {
  if (!result) return { sentDelta: 0, error: 'no response from email provider' }
  if (result.error) {
    return { sentDelta: 0, error: result.error.message ?? result.error.name ?? 'email provider error' }
  }
  return { sentDelta: batchSize, error: null }
}
