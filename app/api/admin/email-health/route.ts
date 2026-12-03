import { NextResponse } from 'next/server'
import { requireCronSecret } from '@/lib/auth'

// Read-only email deliverability probe. The send route can report "sent" even
// when Resend silently rejected the batch, so this surfaces the authoritative
// provider state: is the sending domain verified, and what are recent emails'
// delivery statuses. Aggregate only — never returns recipient addresses.
export async function GET(request: Request) {
  const unauthorized = requireCronSecret(request)
  if (unauthorized) return unauthorized

  const key = process.env.RESEND_API_KEY
  if (!key) return NextResponse.json({ error: 'RESEND_API_KEY not set' }, { status: 500 })
  const headers = { Authorization: `Bearer ${key}` }

  async function get(path: string): Promise<{ status: number; body: unknown }> {
    try {
      const r = await fetch(`https://api.resend.com${path}`, { headers })
      const text = await r.text()
      let body: unknown
      try { body = JSON.parse(text) } catch { body = text }
      return { status: r.status, body }
    } catch (err) {
      return { status: 0, body: err instanceof Error ? err.message : String(err) }
    }
  }

  // Domains + verification status
  const dom = await get('/domains')
  const domList = (dom.body as { data?: unknown })?.data ?? dom.body
  const domains = Array.isArray(domList)
    ? domList.map((d: { name?: string; status?: string; region?: string }) => ({ name: d.name, status: d.status, region: d.region }))
    : dom.body

  // Recent emails, aggregated by delivery status (no addresses)
  const em = await get('/emails?limit=50')
  let recent: unknown
  if (em.status === 200) {
    const rows = (em.body as { data?: unknown[] })?.data ?? em.body
    if (Array.isArray(rows)) {
      const byStatus: Record<string, number> = {}
      let newest: string | null = null
      for (const e of rows as { last_event?: string; status?: string; created_at?: string }[]) {
        const s = e.last_event ?? e.status ?? 'unknown'
        byStatus[s] = (byStatus[s] ?? 0) + 1
        if (e.created_at && (!newest || e.created_at > newest)) newest = e.created_at
      }
      recent = { count: rows.length, byStatus, newest }
    } else recent = { note: 'unexpected emails payload' }
  } else {
    recent = { note: `emails list unavailable (status ${em.status})` }
  }

  return NextResponse.json({ domainsHttpStatus: dom.status, domains, recent })
}
