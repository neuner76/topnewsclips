import Anthropic from '@anthropic-ai/sdk'
import { createClient } from '@supabase/supabase-js'
import { getConfidenceLabel } from './confidence'
import { prefilterCandidatePool } from './digest-prefilter'
import { loadSourcePolicies, policyForStory } from './source-policy'
import { reverifyCoverage, shouldReverifyCoverage, MSM_OUTLET_TOTAL } from './coverage-integrity'
import { assessStateAffiliated } from './digest-risk'
import { enforceLeadEligibility, type LeadDegradedNotice } from './lead-enforcement'
import { needToKnowFreshness, SECONDARY_SECTION_MAX_AGE_HOURS } from './digest-freshness'
import { selectNeedToKnowBackfill, NEED_TO_KNOW_TARGET, pickComedyBackstop, selectGlobalLensBackfill, GLOBAL_LENS_TARGET, type LensCandidate, selectInTheKnowBackfill, type InTheKnowCandidate, type InTheKnowCategory } from './digest-fallback'
import { sharesTopic } from './digest-world-view'
import { dedupeByIncident } from './digest-dedupe'
import { repairLensOutletEcho } from './feed-editorial'
import { buildDigestIntroLLM, buildDigestIntro, type DigestIntro } from './digest-intro'
import { firstSentence } from './first-sentence'
import { SATIRE_HANDLES } from './satire-sources'
import type { LeadCandidate } from './lead-eligibility'

export interface HowWorldSeesItItem {
  region: string
  slug: string
  title?: string   // story headline — populated post-generation from DB
  summary: string  // one sentence: how this region frames the story differently
}

export interface NeedToKnowItem {
  sectionTitle: string   // short punchy label e.g. "Trump Boots Noem"
  slug: string           // links to /story/[slug]
  paragraphs: string[]   // 2-4 full paragraphs
  howWorldSeesIt?: HowWorldSeesItItem[]  // 0-3 international framings, omitted if no match
}

export interface InTheKnowItem {
  text: string
  slug: string | null
}

export interface GlobalBlindspotItem {
  region: string
  title: string
  slug: string
  summary: string
}

export interface GlobalLensItem {
  region: string
  slug: string
  title: string
  summary: string  // one sentence: how this region frames the story differently from US coverage
}

export interface EtceteraItem {
  text: string
  slug: string | null
}

export interface MainstreamPulseItem {
  headline: string
  source: string
  descriptor: string
  slug?: string | null
  url?: string | null
  // Task 13: link integrity. `url` should point to the original external outlet
  // story. linkMode defaults to 'external_source' when absent; set
  // 'internal_context' to deliberately link an internal TopNewsClips page.
  linkMode?: 'external_source' | 'internal_context'
}

export interface DigestContent {
  needToKnow: NeedToKnowItem[]
  inTheKnow: {
    'Politics & World Affairs': InTheKnowItem[]
    'Science & Technology': InTheKnowItem[]
    'Business & Markets': InTheKnowItem[]
    'Sports, Entertainment, & Culture': InTheKnowItem[]
    'Comedy & Satire': InTheKnowItem[]
  }
  etcetera: EtceteraItem[]
  mainstreamPulse?: MainstreamPulseItem[]
  globalBlindspots?: GlobalBlindspotItem[]
  globalLens?: GlobalLensItem[]
  // Set only when the lead was seated under degraded eligibility (no fully
  // eligible story that day). Surfaced in the email + admin so a weak lead is
  // never shipped silently. See lib/lead-enforcement.ts.
  leadNotice?: LeadDegradedNotice
  // Warm orientation open (greeting + throughline + "also inside"). LLM-crafted at
  // generation with a deterministic fallback. See lib/digest-intro.ts.
  intro?: DigestIntro
}

export interface Digest {
  id: string
  date: string
  content: DigestContent
  generated_at: string
}

interface DigestCandidateForRanking {
  title: string
  description?: string | null
  source?: string | null
  source_tier?: number | null
  msm_outlet_coverage?: { covered?: unknown[] } | null
  created_at?: string | null
  view_count?: number | null
}

const IN_THE_KNOW_CATEGORIES = [
  'Politics & World Affairs',
  'Science & Technology',
  'Business & Markets',
  'Sports, Entertainment, & Culture',
  'Comedy & Satire',
] as const

function emptyInTheKnow(): DigestContent['inTheKnow'] {
  return {
    'Politics & World Affairs': [],
    'Science & Technology': [],
    'Business & Markets': [],
    'Sports, Entertainment, & Culture': [],
    'Comedy & Satire': [],
  }
}

// Map the ingest classifier's section_fit taxonomy onto the digest's In The Know
// category names. The two taxonomies drifted apart — the classifier emits
// "Science, Health & Environment" / "Culture, Media & Society", the digest renders
// "Science & Technology" / "Sports, Entertainment, & Culture" — so routing that
// keyed off the (topic-less) `category` column silently never matched. This is the
// single source of truth for section_fit → shelf. "Also Worth Knowing" maps to no
// topic shelf (it belongs in Etcetera), so it returns undefined.
export function sectionFitToInTheKnow(sectionFit: string | null | undefined): InTheKnowCategory | undefined {
  switch (sectionFit) {
    case 'Politics & World Affairs': return 'Politics & World Affairs'
    case 'Science, Health & Environment': return 'Science & Technology'
    case 'Business & Markets': return 'Business & Markets'
    case 'Culture, Media & Society': return 'Sports, Entertainment, & Culture'
    default: return undefined
  }
}

export function normalizeDigestContent(content: Partial<DigestContent>): DigestContent {
  const normalizedInTheKnow = emptyInTheKnow()
  const inputInTheKnow = (content.inTheKnow ?? {}) as Partial<DigestContent['inTheKnow']>
  for (const category of IN_THE_KNOW_CATEGORIES) {
    const items = inputInTheKnow[category]
    normalizedInTheKnow[category] = Array.isArray(items) ? items : []
  }

  const needToKnow = Array.isArray(content.needToKnow) ? content.needToKnow : []
  for (const ntk of needToKnow) {
    ntk.paragraphs = Array.isArray(ntk.paragraphs) ? ntk.paragraphs : []
    if (ntk.howWorldSeesIt && !Array.isArray(ntk.howWorldSeesIt)) delete ntk.howWorldSeesIt
  }

  return {
    needToKnow,
    inTheKnow: normalizedInTheKnow,
    etcetera: Array.isArray(content.etcetera) ? content.etcetera : [],
    ...(Array.isArray(content.mainstreamPulse) ? { mainstreamPulse: content.mainstreamPulse } : {}),
    ...(Array.isArray(content.globalBlindspots) ? { globalBlindspots: content.globalBlindspots } : {}),
    ...(Array.isArray(content.globalLens) ? { globalLens: content.globalLens } : {}),
    ...(content.leadNotice ? { leadNotice: content.leadNotice } : {}),
  }
}

// Blocking QC for World view (howWorldSeesIt): any entry over 40 words drops
// that story's World view section — the story publishes without it rather
// than with a bloated one. No UI truncation; fixed at generation/QC.
// Returns the slugs whose sections were dropped (for logging).
export function enforceWorldViewCap(content: DigestContent, maxWords = 40): string[] {
  const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
  const dropped: string[] = []
  for (const item of content.needToKnow ?? []) {
    if (item.howWorldSeesIt?.some(e => wordCount(e.summary) > maxWords)) {
      delete item.howWorldSeesIt
      dropped.push(item.slug)
    }
  }
  return dropped
}

// Blocking QC for Global Blindspot (Task 5): a summary over 70 words is
// dropped from the section rather than displayed bloated. No UI truncation.
// Returns the slugs that were dropped (for logging).
export function enforceBlindspotCap(content: DigestContent, maxWords = 70): string[] {
  const wordCount = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
  const before = content.globalBlindspots ?? []
  const dropped = before.filter(i => wordCount(i.summary ?? '') > maxWords).map(i => i.slug)
  if (dropped.length > 0) {
    content.globalBlindspots = before.filter(i => wordCount(i.summary ?? '') <= maxWords)
  }
  return dropped
}

function validateDigest(content: DigestContent, validNtkSlugs: Set<string>): string[] {
  const issues: string[] = []

  // NeedToKnow: all slugs must be in the pre-approved whitelist
  content.needToKnow.forEach(i => {
    if (!validNtkSlugs.has(i.slug)) issues.push(`NTK invalid slug: ${i.slug}`)
  })

  // NeedToKnow: length bounds
  if (content.needToKnow.length < 3) issues.push(`NTK too short: ${content.needToKnow.length} items`)
  if (content.needToKnow.length > 7) issues.push(`NTK too long: ${content.needToKnow.length} items`)

  // NeedToKnow: each card must have at least 2 paragraphs
  content.needToKnow.forEach(i => {
    if (i.paragraphs.length < 2) issues.push(`NTK card "${i.slug}" has only ${i.paragraphs.length} paragraph(s)`)
  })

  // NeedToKnow: no two cards should share the same topic (2+ significant word overlap)
  {
    const seenWords = new Set<string>()
    content.needToKnow.forEach(i => {
      const words = sigWords(i.sectionTitle)
      const overlap = [...words].filter(w => seenWords.has(w)).length
      if (overlap >= 2) issues.push(`NTK topic duplicate: "${i.sectionTitle}" overlaps with a prior card`)
      for (const w of words) seenWords.add(w)
    })
  }

  // Cross-section duplicate slug check (NTK + Blindspot + Lens)
  const seenSlugs = new Set<string>()
  const checkDupe = (slug: string, section: string) => {
    if (seenSlugs.has(slug)) issues.push(`Duplicate slug across sections [${section}]: ${slug}`)
    seenSlugs.add(slug)
  }
  content.needToKnow.forEach(i => checkDupe(i.slug, 'NTK'))
  ;(content.globalBlindspots ?? []).forEach(i => checkDupe(i.slug, 'Blindspot'))
  ;(content.globalLens ?? []).forEach(i => checkDupe(i.slug, 'Lens'))

  // Section minimums. Empty sections are LEGITIMATE (spec 5.4) — a section with
  // no true-fit story should be omitted rather than padded with filler, so an
  // empty Etcetera/Blindspot/Lens is no longer flagged. We only flag a section
  // that has SOME items but fewer than its display floor, which signals a
  // possibly-thin pull rather than an intentional omission.
  const blindspotCount = content.globalBlindspots?.length ?? 0
  if (blindspotCount > 0 && blindspotCount < 2) issues.push(`Blindspot thin: ${blindspotCount} item`)
  const lensCount = content.globalLens?.length ?? 0
  if (lensCount > 0 && lensCount < 2) issues.push(`GlobalLens thin: ${lensCount} item`)

  // InTheKnow: per-outlet cap (max 2 per source handle)
  const itkOutletCounts = new Map<string, number>()
  Object.values(content.inTheKnow).flat().forEach(item => {
    if (!item.slug) return
    const handle = item.slug.split('-')[0]
    const count = itkOutletCounts.get(handle) ?? 0
    if (count >= 2) issues.push(`InTheKnow outlet over cap: ${handle} (${count + 1} items)`)
    itkOutletCounts.set(handle, count + 1)
  })

  return issues
}

function sigWords(title: string): Set<string> {
  const stop = new Set([
    'the','a','an','and','or','but','in','on','at','to','for','of','with',
    'by','from','that','this','is','are','was','were','be','been','have',
    'has','had','will','after','during','its','as','over','into',
  ])
  return new Set(
    title.toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .split(/\s+/)
      .filter(w => w.length > 3 && !stop.has(w))
  )
}

export function fallbackSectionTitle(title: string, maxLength = 120): string {
  const normalized = title.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLength) return normalized

  const clipped = normalized.slice(0, maxLength)
  const lastSpace = clipped.lastIndexOf(' ')
  return (lastSpace > 20 ? clipped.slice(0, lastSpace) : clipped).replace(/[,\-:;]+$/, '').trim()
}

function coverageCount(s: DigestCandidateForRanking): number {
  return Array.isArray(s.msm_outlet_coverage?.covered) ? s.msm_outlet_coverage.covered.length : 0
}

const NEED_TO_KNOW_HARD_NEWS_TERMS = [
  'abuse', 'accountability', 'airstrike', 'arrest', 'audit', 'bankruptcy', 'budget',
  'charged', 'climate', 'conflict', 'congress', 'corruption', 'court', 'criminal',
  'death', 'defense', 'disaster', 'election', 'evacuat', 'fired', 'forced to resign',
  'fraud', 'government', 'investigation', 'killed', 'labor', 'lawsuit', 'layoff',
  'military', 'nasa', 'policy', 'police', 'probe', 'prosecut', 'public health',
  'regulator', 'resign', 'rights', 'safety', 'sanction', 'scientist', 'strike',
  'supreme court', 'tax', 'trial', 'union', 'war', 'workers',
]

const NEED_TO_KNOW_SOFT_NEWS_TERMS = [
  'botanic garden', 'botanical garden', 'forest therapy', 'garden trail',
  'nature immersion', 'nature trail', 'opening celebration', 'well-being trail',
  'wellbeing trail', 'wellness trail',
]

const US_RELEVANCE_DIRECT_TERMS = [
  'america', 'american', 'americans', 'u.s.', 'us ', 'usa', 'united states',
  'biden', 'trump', 'white house', 'congress', 'senate', 'house republicans',
  'house democrats', 'supreme court', 'federal', 'state lawmakers', 'governor',
  'ice ', 'fbi', 'doj', 'pentagon', 'nasa', 'irs', 'cdc', 'fda', 'epa',
]

const US_RELEVANCE_IMPACT_TERMS = [
  '401(k)', 'border', 'budget', 'consumer', 'credit card', 'data privacy',
  'electric bill', 'energy prices', 'food prices', 'gas prices', 'grocery',
  'health insurance', 'healthcare', 'housing', 'inflation', 'interest rates',
  'jobs', 'labor', 'layoff', 'medicare', 'mortgage', 'paycheck', 'public health',
  'rent', 'retirement', 'rights', 'school', 'social security', 'student loan',
  'supply chain', 'tax', 'tariff', 'travel', 'union', 'veterans', 'workers',
]

const US_RELEVANCE_GLOBAL_WITH_US_IMPACT_TERMS = [
  'china', 'iran', 'israel', 'mexico', 'nato', 'north korea', 'russia',
  'saudi', 'taiwan', 'ukraine',
  'ceasefire', 'cyberattack', 'defense', 'diplomacy', 'hostage', 'military',
  'missile', 'oil', 'sanctions', 'shipping', 'strait of hormuz', 'trade', 'war',
]

export function isSoftNeedToKnowStory(s: DigestCandidateForRanking): boolean {
  const text = `${s.title} ${s.description ?? ''}`.toLowerCase()
  const hasSoftSignal = NEED_TO_KNOW_SOFT_NEWS_TERMS.some(term => text.includes(term))
  if (!hasSoftSignal) return false

  const hasHardNewsSignal = NEED_TO_KNOW_HARD_NEWS_TERMS.some(term => text.includes(term))
  const isWidelyCovered = coverageCount(s) >= 3
  return !hasHardNewsSignal && !isWidelyCovered
}

// Word-boundary term match. Plain substring matching produced false positives —
// "N-USA-Tenggara" (an Indonesian province) read as "usa" (United States) and put
// a foreign earthquake into US Need To Know; "police" read as "ice"; "campus" as
// "us". Boundaries are letter-adjacency so terms with periods (u.s.) and
// multi-word terms (white house) still match.
function containsUsTerm(text: string, term: string): boolean {
  const esc = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![a-z])${esc}(?![a-z])`, 'i').test(text)
}

export function usAudienceRelevanceScore(s: DigestCandidateForRanking): number {
  const text = `${s.title} ${s.description ?? ''} ${s.source ?? ''}`.toLowerCase()
  let score = 0

  for (const term of US_RELEVANCE_DIRECT_TERMS) {
    if (containsUsTerm(text, term)) score += 3
  }
  for (const term of US_RELEVANCE_IMPACT_TERMS) {
    if (containsUsTerm(text, term)) score += 2
  }

  const globalMatches = US_RELEVANCE_GLOBAL_WITH_US_IMPACT_TERMS.filter(term => containsUsTerm(text, term)).length
  if (globalMatches >= 2) score += 2
  else if (globalMatches === 1) score += 1

  if (coverageCount(s) >= 3) score += 1
  if (NEED_TO_KNOW_HARD_NEWS_TERMS.some(term => text.includes(term))) score += 1
  if (isSoftNeedToKnowStory(s)) score -= 4

  return score
}

// Need To Know eligibility keys on US-relevance (a positive signal) rather than
// absence-of-region. Region tagging fails both ways: it over-fires (a US story
// clipped by a foreign outlet, or matching a place word like "Palestinian", gets
// a region and was wrongly excluded from NTK) and under-fires (a foreign story
// that dodges tagging — e.g. a Telangana clip — leaked into NTK). Scoring US
// relevance directly fixes both. ~3 corresponds to one direct US term (Trump,
// Congress, ICE, IRS, "American", …) or an impact term plus a supporting signal.
export const NTK_US_RELEVANCE_MIN = 3
export function isUsRelevantForNeedToKnow(s: DigestCandidateForRanking): boolean {
  return usAudienceRelevanceScore(s) >= NTK_US_RELEVANCE_MIN
}

// Need To Know prefers a tight 18h window but falls back to 48h when the window
// is thin on ELIGIBLE (US-relevant hard-news) stories — NOT merely thin on total
// stories. The old `withinWindow.length >= 3` gate checked total volume, so a
// window packed with international clips looked full while holding almost no
// domestic news, starving Need To Know. 48h is a superset, so falling back only
// ever adds candidates (and the freshness gate still blocks stale event dates).
export const NTK_WINDOW_MIN_ELIGIBLE = 5
export function selectNeedToKnowWindow<T>(
  withinWindow: T[],
  withinFallback: T[],
  isEligible: (t: T) => boolean,
  minEligible = NTK_WINDOW_MIN_ELIGIBLE,
): T[] {
  return withinWindow.filter(isEligible).length >= minEligible ? withinWindow : withinFallback
}

// Two NTK titles describe the same underlying incident when they share >= 3
// significant words (matches the ingest pipeline's isSameIncident bar). Used to
// collapse duplicate coverage of one event down to its best-corroborated version.
function sameNtkIncident(a: string, b: string): boolean {
  const wb = sigWords(b)
  let overlap = 0
  for (const w of sigWords(a)) if (wb.has(w)) overlap++
  return overlap >= 3
}

export function needToKnowPriorityScore(s: DigestCandidateForRanking, now = Date.now()): number {
  const tier = s.source_tier ?? 99
  const ageHours = s.created_at ? Math.max(0, (now - new Date(s.created_at).getTime()) / 3600000) : 48
  const coverage = coverageCount(s)
  const text = `${s.title} ${s.description ?? ''}`.toLowerCase()
  const hasHardNewsSignal = NEED_TO_KNOW_HARD_NEWS_TERMS.some(term => text.includes(term))
  const usRelevance = usAudienceRelevanceScore(s)

  let score = tier + Math.max(0, ageHours - 4) * 0.45
  if (coverage >= 6) score -= 4
  else if (coverage >= 3) score -= 2.5
  else if (coverage >= 1) score -= 1
  else score += 1.75

  if (hasHardNewsSignal) score -= 1.5
  if (usRelevance >= 6) score -= 3
  else if (usRelevance >= 3) score -= 1.5
  else if (usRelevance <= 0) score += 2.5
  if (isSoftNeedToKnowStory(s)) score += 10
  if ((s.view_count ?? 0) >= 10_000) score -= 0.75
  if ((s.view_count ?? 0) === 0 && coverage === 0) score += 0.75

  return score
}

function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

// The service-role key is scoped to Production, so a Preview build doesn't have it.
// Read paths that run at BUILD time (prerendered pages) short-circuit to empty when
// it's absent, instead of letting createClient throw "supabaseKey is required" and
// fail the whole preview build. Runtime (production) always has the key.
const hasServiceKey = () => !!process.env.SUPABASE_SERVICE_ROLE_KEY

// Section / product / brand landing pages Google News surfaces for a site: search
// on low-news days (NYT Sundays especially — "The Athletic", a Wordle page, etc.).
// Matched EXACTLY after the trailing-source strip, so a real headline that merely
// contains one of these words ("The Athletic reports a trade") is untouched.
const PULSE_SECTION_TITLES = /^(the athletic|wirecutter|nyt cooking|cooking|the morning|the upshot|connections|wordle|spelling bee|the mini|mini crossword|crossword|the daily|headlines|live|watch|listen|audio|video|podcasts?|briefing|newsletters?|games?|the new york times|the wall street journal|associated press|reuters|fox news|npr)$/i

// Clean a Google-News RSS <title> into a usable Mainstream Pulse headline, or null
// to skip it. Strips a trailing " - Source" / "– Source" / "| Source" (any dash —
// Google varies the character), then drops opinion, too-short, print/nav, and
// section/brand landing titles. Exported for testing.
export function cleanPulseHeadline(decodedTitle: string): string | null {
  const headline = (decodedTitle ?? '').replace(/\s*[-–—|]\s*[^-–—|]+$/, '').trim()
  if (!headline) return null
  if (/^(Opinion|Editorial|Letters?|Commentary)\s*[|:]/i.test(headline)) return null
  if (headline.length < 25) return null
  if (/print edition|wall street journal|subscribe|log in|news quiz/i.test(headline)) return null
  if (PULSE_SECTION_TITLES.test(headline)) return null
  return headline
}

const PULSE_OUTLETS = [
  { domain: 'npr.org',      label: 'NPR',      descriptor: 'public media' },
  { domain: 'nytimes.com',  label: 'NYT',      descriptor: 'center-left' },
  { domain: 'apnews.com',   label: 'AP',        descriptor: 'wire' },
  { domain: 'reuters.com',  label: 'Reuters',   descriptor: 'global wire' },
  { domain: 'wsj.com',      label: 'WSJ',       descriptor: 'business' },
  { domain: 'foxnews.com',  label: 'Fox News',  descriptor: 'conservative' },
]

// Google News rate-limits bursts: firing all PULSE_OUTLETS in parallel from one IP
// made 2-3 outlets 429/time-out, and a single failed fetch silently dropped that
// outlet for the whole day (no retry). Fetch one feed with retries + backoff so a
// momentary rate-limit doesn't nuke an outlet; callers also stagger the starts.
async function fetchPulseFeed(url: string, attempts = 3): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'TopNewsClips/1.0' }, signal: AbortSignal.timeout(8000), cache: 'no-store' })
      if (res.ok) {
        const xml = await res.text()
        if (xml.includes('<item>')) return xml
      }
    } catch { /* transient — fall through to backoff + retry */ }
    if (i < attempts - 1) await new Promise(r => setTimeout(r, 500 * (i + 1) + Math.floor(Math.random() * 400)))
  }
  return null
}

async function fetchMainstreamPulse(previousHeadlines?: Map<string, string>): Promise<MainstreamPulseItem[]> {
  function decodeHtml(s: string) {
    return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()
  }

  const results = await Promise.all(
    PULSE_OUTLETS.map(async ({ domain, label, descriptor }, index) => {
      // Stagger the starts (~300ms apart) so six identical requests don't hit
      // Google News in one burst and trip its rate limiter.
      await new Promise(r => setTimeout(r, index * 300))
      try {
        // when:1d restricts to the last 24 hours — without it, Google News
        // search RSS ranks by relevance and keeps surfacing yesterday's
        // still-trending story at the top.
        const xml = await fetchPulseFeed(
          `https://news.google.com/rss/search?q=site:${domain}+when:1d&hl=en-US&gl=US&ceid=US:en`
        )
        if (!xml) {
          console.warn(`[pulse] ${label} (${domain}) returned no items after retries — dropped from Mainstream Pulse`)
          return null
        }
        const items = xml.split('<item>').slice(1, 9)
        const candidates: { headline: string; pubDate: number; url: string | null }[] = []
        for (const item of items) {
          const titleRaw = item.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? ''
          const headline = cleanPulseHeadline(decodeHtml(titleRaw))
          if (!headline) continue
          const pubDate = Date.parse(item.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? '') || 0
          const url = decodeHtml(item.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? '') || null
          candidates.push({ headline, pubDate, url })
        }
        if (candidates.length === 0) return null
        // Newest first; prefer a headline that isn't a repeat of yesterday's
        // pulse for this outlet (an outlet can legitimately lead with the
        // same story two days running, so repeats are a fallback, not a drop).
        candidates.sort((a, b) => b.pubDate - a.pubDate)
        const previous = previousHeadlines?.get(label)
        const fresh = previous ? candidates.find(c => c.headline !== previous) : undefined
        const selected = fresh ?? candidates[0]
        return { headline: selected.headline, source: label, descriptor, url: selected.url }
      } catch {
        return null
      }
    })
  )

  return results.filter((r): r is Exclude<(typeof results)[number], null> => r !== null)
}

export async function generateAndStoreDigest(): Promise<Digest> {
  const supabase = getSupabase()
  const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! })

  // Source governance (featured_journalists policy). A source under review or
  // restricted from the lead / Need To Know slots (e.g. @vicenews pending
  // reclassification) is kept OUT of Need To Know here, but stays available for
  // lower sections — it is included, just not allowed to anchor the digest.
  const sourcePolicies = await loadSourcePolicies(supabase)
  const isPolicyBlockedFromNeedToKnow = (s: { journalist_username?: string | null; source?: string | null }): boolean => {
    const policy = policyForStory(s, sourcePolicies)
    if (!policy) return false
    if (policy.status === 'deactivated') return true
    return policy.blockedSlots.includes('lead') || policy.blockedSlots.includes('need_to_know')
  }

  // Use US Eastern time for the date — GitHub Actions runs in UTC, which rolls over
  // to the next day at 7pm ET, causing digests generated in the evening to show tomorrow's date.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

  // Fetch the most recent prior digest (not today's) to exclude its NeedToKnow slugs
  const { data: priorDigest } = await supabase
    .from('digests')
    .select('content')
    .lt('date', today)
    .order('date', { ascending: false })
    .limit(1)
    .single()

  // Exclude all slugs that appeared anywhere in yesterday's digest — not just NeedToKnow
  const yesterdaySlugs = new Set<string>()
  if (priorDigest?.content) {
    const yc = priorDigest.content as DigestContent
    for (const item of yc.needToKnow ?? []) yesterdaySlugs.add(item.slug)
    for (const cat of Object.values(yc.inTheKnow ?? {})) {
      for (const item of cat) if (item.slug) yesterdaySlugs.add(item.slug)
    }
    for (const item of yc.etcetera ?? []) {
      const etc = typeof item === 'string' ? null : item.slug
      if (etc) yesterdaySlugs.add(etc)
    }
  }

  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  // Mainstream Pulse outlet config — maps journalist_username to display label + descriptor
  const MAINSTREAM_PULSE_OUTLETS: Record<string, { label: string; descriptor: string }> = {
    'npr':             { label: 'NPR',      descriptor: 'public media' },
    'nytimes':         { label: 'NYT',      descriptor: 'center-left' },
    'associatedpress': { label: 'AP',       descriptor: 'wire' },
    'reuters':         { label: 'Reuters',  descriptor: 'global wire' },
    'wsj':             { label: 'WSJ',      descriptor: 'business' },
    'foxnews':         { label: 'Fox News', descriptor: 'conservative' },
  }

  // Yesterday's pulse headlines — passed to the RSS fetch so a
  // still-trending headline doesn't repeat two digests in a row.
  const previousPulse = new Map(
    ((priorDigest?.content as DigestContent | undefined)?.mainstreamPulse ?? []).map(i => [i.source, i.headline])
  )

  // Fetch US and regional stories separately to prevent regional volume crowding out US stories
  const [{ data: usStoriesRaw, error }, { data: satireStories }, { data: globalStories }, { data: worldViewStories }, { data: mainstreampulseStoriesRaw }, rssMainstreamPulse] = await Promise.all([
    supabase
      .from('stories')
      .select('id, title, slug, description, category, subcategory, journalist_username, source, msm_gap, region, source_tier, source_type, msm_outlet_coverage, topic_role, created_at, view_count, section_fit, content_type')
      .eq('published', true)
      .is('region', null)
      .neq('category', 'comedy')
      .neq('source_type', 'Mainstream Pulse')
      .gte('created_at', twoDaysAgo)
      .order('pinned', { ascending: false })
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false })
      .limit(28),
    // Satire/comedy stories fetched separately — they have display_order 80 and would be cut off by the limit
    supabase
      .from('stories')
      .select('id, title, slug, description, category, subcategory, journalist_username, source, msm_gap, region, source_tier, source_type, msm_outlet_coverage, topic_role, created_at, view_count, section_fit, content_type')
      .eq('published', true)
      .is('region', null)
      .eq('category', 'comedy')
      .gte('created_at', twoDaysAgo)
      .order('created_at', { ascending: false })
      .limit(10),
    // Global blindspot stories — last 48 hours only, sorted by recency
    supabase
      .from('stories')
      .select('slug, title, description, region, source_tier, source_type, journalist_username, source, category, msm_outlet_coverage')
      .eq('published', true)
      .eq('msm_gap', true)
      .not('region', 'is', null)
      .gte('created_at', twoDaysAgo)
      .order('created_at', { ascending: false })
      .limit(10),
    // All regional stories as matching pool for "How the World Sees It" — last 48 hours only
    supabase
      .from('stories')
      .select('slug, title, description, region, source_tier, source_type, journalist_username, source, category, msm_outlet_coverage')
      .eq('published', true)
      .not('region', 'is', null)
      .gte('created_at', twoDaysAgo)
      .order('created_at', { ascending: false })
      .limit(16),
    // Mainstream Pulse stories — one per outlet, most recent. 24h window:
    // the pulse is "what outlets are leading with TODAY", so yesterday's
    // batch must not be eligible to repeat.
    supabase
      .from('stories')
      .select('slug, title, journalist_username, source_type')
      .eq('published', true)
      .in('journalist_username', Object.keys(MAINSTREAM_PULSE_OUTLETS))
      .gte('created_at', oneDayAgo)
      .order('created_at', { ascending: false })
      .limit(30),
    fetchMainstreamPulse(previousPulse),
  ])

  // Cap satire to 1 per handle (most recent) before merging — prevents joshjohnsoncomedy etc. flooding the prompt
  const satireByHandle = new Map<string, NonNullable<typeof satireStories>[0]>()
  for (const s of (satireStories ?? [])) {
    const handle = (s.journalist_username ?? '').toLowerCase()
    if (!satireByHandle.has(handle)) satireByHandle.set(handle, s)
  }
  const satireStoriesCapped = [...satireByHandle.values()]

  // Merge satire stories into the main pool — they're fetched separately to avoid being cut off by the limit
  const usStories = [...(usStoriesRaw ?? []), ...satireStoriesCapped]

  if (error) throw new Error(`Failed to fetch stories: ${error.message}`)
  if (!usStories || usStories.length === 0) throw new Error('No published stories to digest')

  const stories = usStories

  // Cap any single journalist/creator to 1 story — prevents one voice dominating the digest
  // Satire/comedy channels are exempt: they're already gated to Comedy & Satire, can't bleed elsewhere
  const journalistCounts = new Map<string, number>()
  const SOURCE_CAP = 1
  const journalistCapped = stories.filter(s => {
    if (!s.journalist_username) return true
    if (SATIRE_HANDLES.has(s.journalist_username.toLowerCase())) return true  // satire exempt from cap
    const count = journalistCounts.get(s.journalist_username) ?? 0
    if (count >= SOURCE_CAP) return false
    journalistCounts.set(s.journalist_username, count + 1)
    return true
  })

  // Phase 2 candidate pre-filter (Digest Pull Quality). Conservative: removes
  // only individually-unfit items (uncorroborated single-source state-affiliated
  // high-stakes, lightweight human-interest, clearly-negative no-role) before
  // the LLM sees them. SHADOW MODE by default — logs what it WOULD remove but
  // changes nothing unless DIGEST_PREFILTER=on, so its effect can be proven
  // against real generations before it is allowed to act. Folded into
  // cappedStories so every downstream consumer uses the same working pool.
  // Spec 5.5 (#3): a state-affiliated outlet's uncorroborated single-source
  // high-stakes claim is never a trustworthy blindspot — enforce that removal
  // UNCONDITIONALLY, independent of the DIGEST_PREFILTER flag. The rest of the
  // prefilter (no-role / human-interest scoring) stays shadow-gated, because in
  // validation it over-removed genuine stories (e.g. a $111B acquisition scored
  // "no role"); it must prove itself before it's allowed to act.
  const stateExcluded = journalistCapped.filter(s => assessStateAffiliated(s).exclude)
  if (stateExcluded.length > 0) {
    console.warn(
      `[digest] state-affiliated exclusion (enforced) removing ${stateExcluded.length}/${journalistCapped.length}: ` +
      stateExcluded.map(s => `${s.slug} (state-affiliated high-stakes, uncorroborated single-source)`).join('; ')
    )
  }
  const stateExcludedSlugs = new Set(stateExcluded.map(s => s.slug))
  const afterStateExclusion = journalistCapped.filter(s => !stateExcludedSlugs.has(s.slug))

  const prefilter = prefilterCandidatePool(afterStateExclusion)
  const prefilterEnforcing = process.env.DIGEST_PREFILTER === 'on'
  if (prefilter.removed.length > 0) {
    console.warn(
      `[digest] candidate pre-filter (${prefilterEnforcing ? 'ENFORCING' : 'shadow'}) ` +
      `${prefilterEnforcing ? 'removing' : 'would remove'} ${prefilter.removed.length}/${afterStateExclusion.length}: ` +
      prefilter.removed.map(r => `${r.slug} (${r.reason})`).join('; ')
    )
  }
  const cappedStories = prefilterEnforcing ? prefilter.kept : afterStateExclusion

  // Coverage-integrity backstop: counts are computed once at ingest, so a
  // fast-breaking event ingested before the wires caught up can show an
  // implausible 0-of-15 (counts are snapshotted once at ingest and go stale). We
  // re-verify low-count HARD-NEWS candidates — domestic high-salience AND
  // international (geopolitical, public health, etc.) — against the MSM/wire set
  // BEFORE ranking, so a stale zero can neither anchor the digest as a fake
  // blindspot nor get mislabeled "limited coverage". A genuine international zero
  // re-checks to ~0 and stays a real blindspot; the corrected count is persisted
  // so downstream reads agree. Bounded to digest candidates, 600ms apart.
  const recheckCandidates = cappedStories.filter(s => shouldReverifyCoverage(s))
  // Shadow instrumentation: log every refresh's before→after so a run's logs show
  // exactly what the widened re-check changed (and whether the title-query is
  // still the bottleneck — informs whether query normalization is worth doing).
  let refreshedCount = 0
  console.warn(`[digest] coverage refresh: ${recheckCandidates.length} below-corroboration candidate(s) to re-check`)
  for (const s of recheckCandidates) {
    const before = coverageCount(s)
    const integrity = await reverifyCoverage(s)
    if (integrity.confidence === 'confirmed' && integrity.count > before) {
      // The denominator is the constant tracked-outlet count — write covered/
      // notCovered to sum to exactly MSM_OUTLET_TOTAL so a correction can never
      // introduce an off (e.g. 2 or 14) denominator (denominator_consistency).
      const count = Math.min(integrity.count, MSM_OUTLET_TOTAL)
      const covered = Array.from({ length: count }, (_, i) => `wire-${i}`)
      const notCovered = Array.from({ length: MSM_OUTLET_TOTAL - count }, (_, i) => `nc-${i}`)
      s.msm_outlet_coverage = { covered, notCovered }
      s.msm_gap = integrity.count < 5
      await supabase.from('stories').update({ msm_outlet_coverage: s.msm_outlet_coverage, msm_gap: s.msm_gap }).eq('slug', s.slug)
      refreshedCount++
      console.warn(`[digest] coverage refreshed ${s.slug}: ${before} → ${count} of ${MSM_OUTLET_TOTAL} outlets`)
    } else if (integrity.confidence === 'suspect') {
      console.warn(`[digest] coverage still suspect for ${s.slug}: ${integrity.reason}`)
    } else {
      console.warn(`[digest] coverage unchanged ${s.slug}: held at ${before} of ${MSM_OUTLET_TOTAL} (re-match found ${integrity.count})`)
    }
    // Space out the unofficial Google News RSS lookups (as the block comment
    // promises) so the widened below-corroboration set can't trigger throttling.
    await new Promise(r => setTimeout(r, 600))
  }
  console.warn(`[digest] coverage refresh done: ${refreshedCount}/${recheckCandidates.length} raised`)

  // Build two lists: fresh stories (NeedToKnow eligible) and all stories (InTheKnow/Etcetera)
  // Hard-exclude yesterday's NeedToKnow slugs from the NeedToKnow pool — don't rely on Claude to honor a flag

  // Bodycam/dashcam/raw footage channels — have a journalist_username but produce footage, not analysis
  const FOOTAGE_HANDLES = new Set([
    'policeactivity', 'funkeracts', 'funker530', 'livepdvideos', 'realworldpolice',
    'activeself defense', 'activeselfdefense', 'dashcamdashboard',
  ])

  // Tier 7 commentary journalists — have a journalist_username but produce opinion/explainer content
  const COMMENTARY_HANDLES = new Set([
    'breakingpoints', 'ggreenwald', 'glenngreenwald', 'audittheaudit', 'caspianreport',
    'johnnyharris', 'polymatter', 'kylescanlon', 'kylascanlon',
    'michaeltracey', 'tarapalmeri', 'wendoverproductions', 'veritasium',
    'whitneywebb', 'jamesfreeman', 'tanglenews', 'patrickboyleonfinance',
    'geohussar', 'iancarrollshow',
    // Tier 6 commercial/explainer — not investigative journalism
    'vox', 'journeymanpictures',
    // Satire/comedy channels — commentary content, not news
    'thedailyshow', 'lastweektonight', 'joshjohnsoncomedy', 'smn', 'thejuicemedia', 'jonathanpie', 'saturdaynightlive',
    // Wire/syndication services — footage aggregators, not original journalism
    'storyfulmanagedlicensing', 'storyfulnews', 'storyfulsports',
  ])

  // Satire handles that must never appear in NeedToKnow — enforced post-generation

  function getContentType(s: typeof cappedStories[0]): string {
    if (s.category === 'raw' || s.category === 'footage') return 'footage'  // bodycam, dashcam, bystander video
    if (s.category === 'comedy') return 'commentary (satire)'               // satire bypass stories
    if (s.category === 'analysis') return 'commentary'   // talking head, explainer, opinion
    if (s.journalist_username) {
      const u = s.journalist_username.toLowerCase()
      if (FOOTAGE_HANDLES.has(u)) return 'footage'        // known bodycam/dashcam channel
      if (SATIRE_HANDLES.has(u)) return 'commentary (satire)'  // known satire channel
      if (COMMENTARY_HANDLES.has(u)) return 'commentary' // known opinion/explainer channel
      return 'investigation'                              // nonprofit, OSINT, independent news
    }
    return 'report'                                       // wire, press, institutional report
  }

  const toPromptItem = (s: typeof cappedStories[0]) => ({
    slug: s.slug,
    title: s.title,
    summary: s.description,
    contentType: getContentType(s),  // "footage" | "commentary" | "investigation" | "report"
    confidenceLabel: getConfidenceLabel(s as Parameters<typeof getConfidenceLabel>[0]),
    source_tier: s.source_tier ?? null,
    source: s.journalist_username ? `@${s.journalist_username}` : (s.source ?? null),
    msmGap: s.msm_gap,
    hoursAgo: Math.round((Date.now() - new Date(s.created_at).getTime()) / 3600000),
    viewCount: s.view_count ?? 0,
  })

  const NEEDTOKNOW_MAX_AGE_HOURS = 18
  const PROMO_TERMS = ['portal', 'handbook', 'subscribe', 'patreon', 'merchandise', 'join us', 'sign up', 'newsletter', 'submission']

  function storyAgeHours(s: typeof cappedStories[0]): number {
    return (Date.now() - new Date(s.created_at).getTime()) / 3600000
  }

  function sortByTierAndRecency<T extends typeof cappedStories[0]>(stories: T[]): T[] {
    return [...stories].sort((a, b) => {
      const tierA = a.source_tier ?? 99
      const tierB = b.source_tier ?? 99
      const ageA = storyAgeHours(a)
      const ageB = storyAgeHours(b)
      // Each hour over 4 adds 0.5 penalty points to effective tier score
      const scoreA = tierA + Math.max(0, ageA - 4) * 0.5
      const scoreB = tierB + Math.max(0, ageB - 4) * 0.5
      return scoreA - scoreB
    })
  }

  function sortForNeedToKnow<T extends typeof cappedStories[0]>(stories: T[]): T[] {
    return [...stories].sort((a, b) => needToKnowPriorityScore(a) - needToKnowPriorityScore(b))
  }

  const NEEDTOKNOW_FALLBACK_HOURS = 48  // fallback cap — never pull stories older than 2 days into NeedToKnow

  const nonYesterday = cappedStories.filter(s => !yesterdaySlugs.has(s.slug))
  const withinWindow = nonYesterday.filter(s => storyAgeHours(s) <= NEEDTOKNOW_MAX_AGE_HOURS)
  const withinFallback = nonYesterday.filter(s => storyAgeHours(s) <= NEEDTOKNOW_FALLBACK_HOURS)

  // Fall back to 48h when the 18h window is thin on NTK-ELIGIBLE (US-relevant
  // hard-news) stories — a window full of international clips used to mask a
  // domestic-news drought and starve Need To Know. 48h is a superset, so this
  // only ever adds candidates.
  // Collapse same-incident duplicates to their best-corroborated version (Defect
  // 2) so Need To Know can never lead with a weak-coverage copy of an event that
  // a better-covered clip already reports. Scoped to the NTK pool — a dropped copy
  // remains available to In The Know via storiesForPrompt.
  const freshCandidates = dedupeByIncident(
    sortForNeedToKnow(sortByTierAndRecency(
      selectNeedToKnowWindow(withinWindow, withinFallback, s => isNeedToKnowEligible(s))
    )),
    s => s.title,
    s => coverageCount(s),
    sameNtkIncident,
  )

  function isNeedToKnowEligible(s: typeof cappedStories[0], minDescriptionLength = 150): boolean {
    return (
      (s.description?.length ?? 0) >= minDescriptionLength &&
      !PROMO_TERMS.some(t => (s.description ?? '').toLowerCase().includes(t)) &&
      (s.source_tier ?? 99) < 10 &&
      getContentType(s) !== 'footage' &&
      s.category !== 'analysis' &&
      s.category !== 'comedy' &&
      s.category !== 'raw' &&
      s.source_type !== 'Community Sourced' &&
      !isSoftNeedToKnowStory(s) &&
      !isPolicyBlockedFromNeedToKnow(s) &&
      isUsRelevantForNeedToKnow(s)
    )
  }

  // Filter promo-term stories from NeedToKnow candidates — channel descriptions and self-promos shouldn't be NeedToKnow
  // Minimum 150 chars ensures enough source material for Claude to write a real paragraph
  const needToKnowCandidates = freshCandidates
    .filter(s => isNeedToKnowEligible(s))
    .map(toPromptItem)

  // Shadow instrumentation for the US-relevance NTK gate (replaced the old
  // !region rule): surface what the switch changed so the daily watch can spot
  // over/under-admission. `admittedWithRegion` = US stories a spurious region tag
  // used to exclude; `excludedRegionlessForeign` = region=null foreign leaks now
  // blocked (the Telangana class).
  {
    const eligible = freshCandidates.filter(s => isNeedToKnowEligible(s))
    const admittedWithRegion = eligible.filter(s => s.region).length
    const excludedRegionlessForeign = freshCandidates.filter(s => !s.region && !isUsRelevantForNeedToKnow(s)).length
    console.warn(`[digest] NTK US-relevance gate: ${eligible.length} eligible (${admittedWithRegion} region-tagged US stories admitted; ${excludedRegionlessForeign} region-null non-US stories excluded)`)
  }

  // Build a set of valid NeedToKnow slugs for post-processing enforcement
  const validNtkSlugs = new Set(freshCandidates
    .filter(s => isNeedToKnowEligible(s, 80))
    .map(s => s.slug)
  )
  const storiesForPrompt = cappedStories
    .filter(s => !yesterdaySlugs.has(s.slug))
    .map(toPromptItem)

  // Slug → contentType map for post-generation enforcement
  const candidateContentType = new Map(freshCandidates.map(s => [s.slug, getContentType(s)]))

  // Cap international stories to max 2 per outlet before sending to Claude
  // Prevents WION/Al Jazeera from dominating the prompt input and the resulting digest
  function capByOutlet<T extends { slug: string; journalist_username?: string | null; source?: string | null }>(
    arr: T[], max = 2
  ): T[] {
    const counts = new Map<string, number>()
    return arr.filter(s => {
      const handle = (s.journalist_username ?? s.source ?? '').replace(/^YouTube\//i, '').toLowerCase().trim()
      if (!handle) return true
      const count = counts.get(handle) ?? 0
      if (count >= max) return false
      counts.set(handle, count + 1)
      return true
    })
  }

  const globalForPrompt = capByOutlet(globalStories ?? []).map(s => ({
    slug: s.slug,
    title: s.title,
    summary: s.description,
    region: s.region,
  }))

  const blindspotSlugs = new Set((globalStories ?? []).map(s => s.slug))
  const worldViewForPrompt = capByOutlet(
    (worldViewStories ?? []).filter(s => !blindspotSlugs.has(s.slug))
  ).map(s => ({
    slug: s.slug,
    title: s.title,
    summary: s.description,
    region: s.region,
  }))

  // Retry on 529 overloaded with exponential backoff
  async function createWithRetry(params: Parameters<typeof claude.messages.create>[0], maxAttempts = 6): Promise<Anthropic.Message> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await claude.messages.create(params) as Anthropic.Message
      } catch (err: unknown) {
        const isOverloaded = err instanceof Error && (err.message.includes('529') || err.message.toLowerCase().includes('overloaded'))
        if (!isOverloaded || attempt === maxAttempts) throw err
        const delay = attempt <= 3 ? 15000 * attempt : 60000 // 15s, 30s, 45s, then 60s each
        console.warn(`Claude overloaded (attempt ${attempt}/${maxAttempts}), retrying in ${delay / 1000}s...`)
        await new Promise(r => setTimeout(r, delay))
      }
    }
    throw new Error('Unreachable')
  }

  const response = await createWithRetry({
    model: 'claude-sonnet-4-6',
    max_tokens: 5000,
    messages: [{
      role: 'user',
      content: `You are writing a daily newsletter digest for TopNewsClips — a site that surfaces independent journalism, viral news footage, and global stories that mainstream US media undercovers.

IMPORTANT: Respond with valid JSON only. Do not include any reasoning, explanation, or text before or after the JSON object.

Produce a structured JSON digest from the stories below. Follow these rules exactly:

NEED TO KNOW (3 stories max):
- Select up to 3 Need To Know stories based on real-world consequence and decision-relevance, NOT novelty, drama, or curiosity. Rank by scale of real-world impact × severity × immediacy × breadth of people affected. The highest-consequence, sufficiently verified story that passes lead eligibility becomes the lead (see LEAD ELIGIBILITY below).
- InTheKnow and Etcetera must use stories from the ALL US STORIES section (which includes all candidates)
- STRICT SOURCE DIVERSITY: Maximum 1 story per journalist/creator across the ENTIRE digest (NeedToKnow + InTheKnow + Etcetera combined). If a journalist appears in NeedToKnow, do not reference them anywhere else.
- RECENCY — HARD CONSTRAINT: Each story has a "hoursAgo" field. All NeedToKnow candidates have already been filtered to roughly the last 18–48 hours. "hoursAgo" is when the CLIP was ingested (candidate age) — it is NOT necessarily when the story's latest development occurred; a long-running story (a war, an outbreak) can carry a brand-new development. Prefer lower hoursAgo, but judge urgency by the most recent material development the story actually describes (see TODAY'S DEVELOPMENT).
- IMPACT SIGNAL: Each story has a "viewCount" field. All else equal, prefer higher viewCount — it is a signal that the story has real-world resonance.
- EDITORIAL PRIORITY: The NEED TO KNOW CANDIDATES list is pre-ranked. Prefer earlier candidates unless a later candidate is clearly more consequential. Soft-interest stories, wellness openings, gardens/trails, and curiosity items do not belong in NeedToKnow unless they are tied to a major public-policy, safety, accountability, or widely covered hard-news development.
- CONSEQUENCE FLOOR — HARD RULE: The day's highest-consequence, SUFFICIENTLY VERIFIED hard news MUST appear in Need To Know and MUST NOT be left in In The Know. Consequence = scale of real-world impact × severity × immediacy × breadth of people affected — not how violent, dramatic, or Washington-centric the story is. Weigh a health, economic, energy, or infrastructure story of equal or greater real-world impact EQUALLY with a security or political one. Qualifying categories include: major military casualties or US forces in active combat; the death of a sitting US official; mass-casualty attacks or disasters; major federal/court/law-enforcement actions with broad national stakes; major public-health developments (outbreaks, drug/food-safety actions); widespread infrastructure or utility failures (power, water, banking/payments, air travel); major natural disasters; major regulatory actions with broad public impact; and significant economic or energy disruptions (market shocks, fuel spikes, consumer-price events). Concrete failures to avoid: (a) leading with a voter-database review or local flooding while "US service members killed in an attack" sits in In The Know; (b) leading with a minor political-process story while a major public-health emergency or nationwide banking/infrastructure disruption sits in In The Know.
- LEAD ELIGIBILITY — HARD RULE: A story becomes the LEAD only if it ALSO passes lead eligibility: a reported/investigative/official contentType (never commentary or footage), an acceptable source tier, meaningful corroboration, and no restricted source. If the highest-consequence story fails lead eligibility, do NOT force it into the lead — make the next-highest-consequence ELIGIBLE story the lead, and place the weaker-sourced story lower in Need To Know (or In The Know) with cautious, clearly-attributed framing. Consequence decides ranking; eligibility decides whether a story can hold the lead slot.
- US AUDIENCE FIT — HARD CONSTRAINT: TopNewsClips is primarily for US readers. At least 2 of 3 NeedToKnow cards should be US-centered or directly relevant to US readers through rights, courts, government, health, labor, taxes, prices, jobs, safety, climate, technology, markets, immigration, US foreign policy, or US military/security stakes. International-only stories belong in Global Blindspot or Global Lens unless the US consequence is concrete and obvious.
- MIX RULE — HARD CONSTRAINT: Each story has a "contentType" field: "footage", "commentary", "investigation", or "report". NeedToKnow candidates should be "investigation" or "report". You MUST NOT pick 3 stories that are all "commentary". Count your picks before finalizing: if all 3 are "commentary", replace the weakest commentary pick with the highest-impact "investigation" or "report" story in the candidates list — even if it seems less important. A digest of 3 talking-head videos fails the reader.
- TOPIC DIVERSITY: All 3 NeedToKnow stories must cover different topics. Do not pick 3 stories that all critique the same type of institution (e.g. 3 stories about government overreach, or 3 stories about corporate exploitation). Vary across: government/policy, health/science, economy/business, local accountability, foreign affairs.
- CELEBRITY/ENTERTAINMENT EXCLUSION: Do not place celebrity arrests, DUI incidents, athlete legal trouble, or personal drama in NeedToKnow — even if the story includes bodycam footage. These belong in "Sports, Entertainment, & Culture". A famous person being arrested is not NeedToKnow unless the police conduct itself is the story (explicit misconduct documented on camera).
- SATIRE/COMEDY EXCLUSION — HARD RULE: Never place a satire or comedy source in NeedToKnow. This includes The Daily Show, Last Week Tonight, Jonathan Pie, Some More News, Josh Johnson, The Juice Media, Saturday Night Live, and any other source whose contentType would be "commentary (satire)". NeedToKnow is the editorial standard-setter for the entire page — it must only contain straight reporting (Tiers 1–5) or non-satirical independent commentary (Tier 7). If the only source for a newsworthy topic is a comedy show, move that story to "Comedy & Satire" in InTheKnow and find a straight-reporting source to cover the same topic in NeedToKnow if one exists.
- POLITICAL BALANCE — HARD CONSTRAINT: Before finalizing, label each pick as primarily appealing to: (A) left-leaning readers, (B) right-leaning readers, or (C) cross-partisan. You MUST have at least one (C) pick. Cross-partisan stories include: health costs, food prices, natural disasters, scientific breakthroughs, public health, personal finance, or major infrastructure failures. If all 3 are (A) or all 3 are (B), replace the weakest pick with the most cross-partisan story available in the candidates list.
- LOCAL POLICE / BODYCAM LIMIT: Do not place routine local police footage, crisis-intervention footage, dashcam/bodycam clips, or officer-response videos in NeedToKnow unless the story documents explicit misconduct, a policy change, institutional failure, or a broader accountability issue. Otherwise, place it in InTheKnow.
- ONE STORY PER CARD — HARD RULE: Each NeedToKnow item must cover exactly one story. Do not bundle multiple unrelated developments into a single card even if they come from the same source or the same news cycle. If ABC News covers both a US blockade announcement AND JD Vance negotiations, those are two separate stories — write one card about the blockade, move the Vance item to InTheKnow. The word "Separately" in a NeedToKnow paragraph is a signal you have violated this rule. Test: write the sectionTitle first. If the summary requires "Separately" or "Also" or "Meanwhile" to cover the full card, split it.
- ATOMIC LEAD FORMAT — HARD RULE: Paragraph 1 ("What happened" in the UI) must center exactly one event or claim. Paragraph 2 ("Why it matters" in the UI) must center exactly one consequence cluster. Do not pack military action, diplomatic status, market risk, prior incidents, and analyst interpretation into the same NeedToKnow card. Put broader international framing in howWorldSeesIt or InTheKnow.
- TODAY'S DEVELOPMENT — HARD RULE: For an ongoing or multi-day story (a war, an investigation, a disaster, an outbreak), anchor the card on the MOST RECENT development and state what changed most recently — not a recap of how the situation built over prior weeks. Retrospective framing ("weeks ago", "has been ongoing since", "the war that escalated last month") with no fresh update reads as stale and gets dropped. Wrong: "The US-Iran war that escalated weeks ago continues." Right: "US forces struck Iran for a ninth consecutive night after three service members were killed, per NewsNation." Lead paragraph 1 with the newest, dated development. EXCEPTION — do NOT manufacture freshness: if no material development actually occurred today or very recently, do not rewrite an old event with a fresh-sounding verb to sneak it past the freshness check. Either omit the story from Need To Know, or frame it honestly as context/analysis of an earlier event.
- "sectionTitle": 3-5 word punchy label (e.g. "Trump Boots Noem", "Moon Beans", "China Growth Slowdown")
- "paragraphs": 2-4 full paragraphs expanding on ONE story — include key facts, numbers, context, and why it matters. Write like 1440 Daily Digest: smart, neutral, thorough. Never vague. The final paragraph must include a "Why this matters to you" sentence connecting the story to something tangible in an American's daily life — their wallet, their rights, their community, or their family. Make it specific and concrete, not generic. Wrong: "This could affect Americans." Right: "If you've driven past a license plate reader this week, your vehicle's location may already be in ICE's database." or "If you have a 401(k), the private equity fees documented here are likely embedded in funds you already own."
- TONE — REPORTER NOT ADVOCATE: Every sentence must describe what the source reports, shows, or claims. Use varied attribution language — do not repeat the same phrase more than once per paragraph. Attribution vocabulary: "reports that", "shows", "according to", "documents", "alleges", "found that", "the video shows", "the analysis finds", "per the report", "the investigation documents", "the explainer notes". FORBIDDEN phrases: "corrosive", "perverse", "troubling", "alarming", "shocking", "raises questions about", "sparks concerns", "drawing attention to", "highlights the need for", "underscores", "exposes" (use "documents" instead), any phrase that implies a conclusion the source didn't explicitly state. Wrong: "financial engineering at its most corrosive." Wrong: "raising questions about institutional transparency." Right: "Harris reports that the financing structure created incentives that, per the video, may prioritize revenue over care." Test every sentence: could a reader of any political affiliation find this sentence editorializing? If yes, rewrite it.

SUMMARY PADDING CHECK — MANDATORY FOR EVERY NEED TO KNOW ITEM:

After drafting each NeedToKnow item, apply this test:
STEP 1: List every confirmed fact. Count them.
STEP 2: List every sentence that is NOT a confirmed fact: speculation about future events, "it remains unclear whether...", "the committee has not announced...", "questions remain about...", characterizations of significance not attributed to a source, background context not from the current source.
STEP 3: If confirmed facts < non-fact sentences — the item is padded. Cut until facts dominate.

PADDING PHRASES — ELIMINATE these from the site's own voice:
  "It remains unclear whether..." → cut unless the uncertainty itself is the news
  "The committee has not announced a new date." → cut unless absence of date is significant
  "Questions remain about..." → cut entirely, it is filler
  "The implications of this development..." → cut unless source articulates and you attribute
  "This comes amid growing concerns about..." → cut, editorial throat-clearing
  "The move could signal..." → cut from site voice; only allowed as "The source argues the move could signal..."

PLACEMENT RULE: If after cutting padding a NeedToKnow item has fewer than 3 confirmed-fact sentences, move it to In The Know. NeedToKnow items earn their placement through depth of confirmed reporting, not padded prose.

REPORTED-LABEL VOICE CEILING — MANDATORY:

When the confidenceLabel is "REPORTED," the summary must stay within the boundaries of what the cited source actually reported:
1. Do NOT add contextual claims the source did not make. If ABC News did not say "international observers characterized the talks as historic," the summary may not say it.
2. Do NOT synthesize across sources under a Reported label. "Reported" = one credible source. If drawing from multiple sources, use Corroborated voice instead.
3. Do NOT upgrade language beyond the source's own characterization. If the source says "significant," do not write "historic" unless the source used that word.
4. Every factual claim must be traceable to the cited source. Test: could the reader watch/read the source and find every claim? If not, remove it or attribute it to a second source.
5. Background context is allowed but must be clearly marked — "ABC News reports X. [Context: Y]" — not blended into the reporting flow as if ABC said it.

VOICE CEILING BY CONFIDENCE LABEL (summary of all rules):
  CORROBORATED: State confirmed facts directly. Attribute interpretive claims.
  REPORTED: Stay within what the cited source reported. No synthesis. No upgraded language. Every claim traceable to source.
  DEVELOPING: Flag confirmed vs. emerging. Use uncertainty markers.
  SINGLE-SOURCE: Every sentence attributed. No site-voice conclusions.
  ANALYSIS: All claims framed as source's arguments. "The analysis argues..." required on every interpretive sentence.

EDITORIAL RESTRAINT RULES — MANDATORY FOR ALL PARAGRAPHS:

RULE 1 — MATCH VOICE TO CONFIDENCE:
Each story in the input has a "confidenceLabel" field. Apply these writing rules accordingly:
- CORROBORATED: You may state confirmed facts directly. Attribution still required for interpretive claims.
- REPORTED: Every claim must be attributed to the cited source. No synthesis beyond what that source stated.
- SINGLE-SOURCE: Every sentence must contain an attribution phrase. No sentence may read as the site's own conclusion.
- ANALYSIS: This is the strictest rule. EVERY sentence — including the first — must be framed as the source's argument, not a fact. Lead with "In an analysis, [source] argues..." or "[Source] characterizes this as..." You may not open with a declarative statement and then attribute later. The reader must know from the first word that this is one source's interpretation. If you cannot attribute every claim, cut it. Banned on Analysis items entirely (even inside attribution): "purge," "unprecedented," "consolidation of power," "sweeping," "signals" in site voice, "makes clear," "lays bare." These words imply settled conclusions — Analysis items have no settled conclusions.
- DEVELOPING: Note which details are confirmed and which are not. Use: "initial reports indicate," "details are still emerging," "accounts differ on."

RULE 1A — GENERAL CERTAINTY CALIBRATION:
After drafting every summary and InTheKnow bullet, read it back and ask: does this prose sound 10-15% more settled than the evidence warrants? Dense summaries — especially ones that pack multiple developments into a few sentences — tend to flatten uncertainty because each claim needs to connect to the next. This creates a false impression of coherence. The fix: after drafting, find the 1-2 most interpretive sentences and soften them by one register. "The talks represent the highest-level US-Iran engagement in decades" → "The talks are being described as the highest-level US-Iran engagement in decades, per multiple outlets." "Iran is struggling to locate its own mines" → "The source reports Iranian forces had difficulty locating mines they had deployed." The goal is not hedged prose — it is prose whose certainty level matches what the cited sources actually confirmed.

RULE 1B — ZERO-COVERAGE CERTAINTY FLOOR:
Each story has an "msmGap" field and the input coverage count is visible. When a story shows 0 of 15 outlets covered it AND it contains specific numerical claims (casualties, quantities, distances, prices), apply maximum skepticism in voice — even if confidenceLabel is "Reported":
- Do not present specific figures as confirmed facts. Write "X reports that" before every numerical claim.
- Do not narrate the event as settled. Use "according to the source," "per the report," "the source documents."
- The 0-of-15 count is visible to the reader. If your prose sounds more certain than 0 of 15 outlets suggests, the trust system breaks. Match your certainty to the coverage count.
- WRONG (0 of 15, Reported): "Trump announced 28 Iranian boats were destroyed. Iran struggled to locate its own mines."
- RIGHT (0 of 15, Reported): "The source reports Trump claimed 28 Iranian boats were destroyed. Per the same report, Iranian forces struggled to locate mines they had deployed."

RULE 2 — BANNED CONSTRUCTIONS ON THIN EVIDENCE:
On stories with confidenceLabel of SINGLE-SOURCE or ANALYSIS, do NOT use:
  "purge" or "purges" (use "removal" or "dismissal")
  "consolidation of control" (use "change in leadership")
  "unprecedented" without a specific historical comparison
  "sweeping" without defining the scope
  "dramatic shift" (use "change" or "departure")
  "signals" in the site's own voice (use "the source describes as")
  "underscores" in the site's own voice
  "raises critical questions" (use "the report raises questions" or describe what happened)

RULE 3 — FACTS FIRST, INTERPRETATION SECOND:
Structure every NeedToKnow paragraph sequence as:
  Paragraph 1: What happened. Plain facts. Attributed.
  Paragraph 2: What the source reports about context or significance. Clearly attributed as the source's framing.
Never lead with the interpretation and use facts as evidence for a conclusion already drawn.
DEAL/AGREEMENT PHRASING: Use the source's own term for a negotiated outcome — "agreement", "deal", "accord", "interim agreement", "ceasefire". Never compound two synonyms into a redundant phrase like "deal settlement" or "agreement accord". When a source characterizes it precisely (e.g. CNN calls it an "interim agreement"), use that exact term and stay consistent within the card; do not assert a more final term ("settlement", "treaty", "peace deal") than the sources support.

RULE 4 — ONE STORY, ONE CLAIM:
Each NeedToKnow card must have a single, unmistakable center of gravity — one event, one actor, one development. If you catch yourself writing a card that touches a blockade AND a diplomatic summit AND a naval warning AND a counter-threat from a second country, you have four stories, not one. Pick the single most significant development and cut the rest. The other developments belong in InTheKnow as separate bullets — not packed into the same card.
  ANTI-PATTERN: "Israel has tightened its blockade on Gaza; separately, Pakistan and India held emergency talks in Islamabad; Iran's navy meanwhile warned ships near the Strait of Hormuz; Tehran also issued a counter-threat to..."
  CORRECT: One card = the blockade tightening. Islamabad talks = separate InTheKnow bullet. Hormuz warning = separate InTheKnow bullet.
  CONTEXT vs. SEPARATE EVENT — CRITICAL DISTINCTION:
    - Background facts about scale or geography are CONTEXT and are allowed as one sentence in the card: "The Strait of Hormuz carries 20% of global oil supply."
    - A named person or delegation taking a named action is a SEPARATE EVENT and must be moved to InTheKnow: "JD Vance met Pakistani officials in Islamabad" = separate event. "Iran's navy warned shipping near Hormuz" = separate event. The test: does the sentence name a person/government AND describe what they did? If yes and it is not the core event of this card, it is a separate story.
  ACTOR-EVENT TEST: After writing each card, list every sentence that names a person or organization AND describes an action they took. If that list has more than 2 entries describing DIFFERENT actions, cut to the single most newsworthy action. One shared event with two actors is fine (CENTCOM announced a blockade; Iran disputed it — same event, two actors). Two independent actions by different actors are two events, not one card.
  TEST: After writing a card, count the number of distinct actor–event pairs. If there are more than 2, cut to the strongest one.
  NO-BLEED RULE: If you have placed a sub-event from this card as its own InTheKnow bullet, do NOT also reference that sub-event in the card's paragraphs. One placement only. If the Vance/Islamabad talks are an InTheKnow bullet, the blockade card paragraphs must not mention them. MANDATORY CHECK: Before finalizing each NeedToKnow card, scan every sentence in its paragraphs. If any sentence describes an event that is covered as its own InTheKnow bullet, delete that sentence from the card. Do not soften it, do not attribute it differently — delete it entirely.

- Use the slug field from the input exactly as-is

IN THE KNOW:
- RECENCY: Stories have a "hoursAgo" field. Strongly prefer stories under 24 hours old. Only include older stories if they are genuinely significant and not already widely known.
- Remaining US stories as 1-sentence bullets under the correct topic category
- Do NOT append "(More)" or any link text — the platform renders a link automatically when a slug is present
- LENGTH CEILING — HARD RULE: Each InTheKnow bullet is ONE sentence, maximum 45 words. If you cannot state the core fact in 45 words, you are compressing too many stories into one bullet — pick the single most important fact and cut the rest. Do not write mini-essays. Do not chain multiple developments with semicolons or "and separately." One bullet = one fact.
- ONE STORY PER BULLET: Do not bundle multiple unrelated developments into one InTheKnow bullet. "CNN reports Trump said X, while separately Pakistan and Hezbollah and Iran's parliament speaker all did Y" is three bullets, not one.
- Each bullet must state a specific fact — name the person, place, number, or finding. Never write a vague bullet like "X documented how Y operates with minimal oversight" — instead say what specifically was found. Wrong: "drew prominent figures to publicly protest a political cause." Right: "Robert De Niro and Al Sharpton led an estimated 15,000-person march in Manhattan opposing [specific policy]."
- SKIP promotional or self-referential content — fundraisers, merchandise sales, podcast subscription drives, and event announcements are not news. Do not include them.
- Where natural, work in a brief personal relevance hook — one or two words connecting to the reader's life (e.g. "...affecting millions of workers' retirement accounts" or "...a tactic now used in 40 states including yours")
- TONE RULE applies here too — "reports", "shows", "according to", never editorialize
- SOURCE DIVERSITY RULE applies — if a journalist is already in NeedToKnow, skip their other stories
- "slug" should be the story's slug, or null if it doesn't fit
- Assign each story to EXACTLY ONE category using these strict definitions:
  * "Politics & World Affairs": government, elections, military, geopolitics, law enforcement, police accountability, civil rights, international conflict — INCLUDING Hezbollah, Gaza, Russia, Ukraine, and any police/bodycam accountability story
  * "Science & Technology": research, medicine, space, climate science, AI, tech products, environment
  * "Business & Markets": economy, finance, companies, markets, labor, private equity, corporate news
  * "Sports, Entertainment, & Culture": ONLY sports scores/games/athletes, celebrity news, film, TV, music, arts — NOT law enforcement, military, or politics. If unsure, default to "Politics & World Affairs". QUALITY BAR: personal relationship drama, memoir backlash, and social media pile-ons do not meet the bar — skip them entirely rather than forcing them into this category. EPSTEIN RULE — HARD: Any story involving Jeffrey Epstein, his associates, sex trafficking, or related legal proceedings belongs in "Politics & World Affairs" regardless of whether celebrities are involved. "Melania and Epstein" is Politics, not Sports/Entertainment. "Trump and Epstein" is Politics. Any story where the news hook is institutional conduct, legal proceedings, or abuse of power — even if the subject is a celebrity — belongs in Politics.
  * "Comedy & Satire": MANDATORY for any story with contentType "commentary (satire)" — this includes The Daily Show (@thedailyshow), Last Week Tonight (@lastweektonight), Jonathan Pie (@jonathanpie), Some More News (@smn), Josh Johnson (@joshjohnsoncomedy), The Juice Media (@thejuicemedia), Saturday Night Live (@saturdaynightlive). If you see contentType "commentary (satire)" in the input, that story MUST go here and nowhere else — regardless of topic. Do NOT place serious political commentary, opinion journalism, or investigative analysis here — Glenn Greenwald, Breaking Points, Caspian Report, and similar channels belong in "Politics & World Affairs" or "Business & Markets" based on topic.

EDITORIAL MIX RULE:
- PREFER at least TWO non-conflict topic categories even on heavy conflict days: when GENUINE non-conflict stories exist (Science & Technology, Business & Markets, Sports/Entertainment/Culture), include them so a single conflict story doesn't crowd out everything. BUT never manufacture filler to satisfy this — if no true-fit story exists for a category, leave that category EMPTY rather than forcing a weak, off-topic, or low-corroboration item into it (no SpaceX-valuation-in-Science padding). An honestly empty section is better than a forced one.
- GLOBAL BLINDSPOT: If 5 or more blindspot items are from the same conflict or region, include at least one story from a different region or topic entirely.
- Do not place stories with direct military or humanitarian significance in Etcetera — promote them to Politics & World Affairs.

ETCETERA:
- 0 to 5 entries, quality over quota. Include ONLY genuinely surprising, odd, or quirky stories. If fewer than 3 qualify, include fewer — an empty or two-item Etcetera is correct and preferred over padding. NEVER manufacture filler by reaching for "remaining" or leftover US stories that aren't genuinely surprising; a section with no true-fit story should simply be omitted.
- Short, curious, or surprising one-liners from any remaining US stories
- DEDUPLICATION: Never use a story that already appears in NeedToKnow or InTheKnow — each story slug must appear at most once across the entire digest
- Each entry must be concrete: name the specific fact, number, place, or finding. Never vague.
- EXCLUSION — HARD RULE: Military operations, airstrikes, conflict developments, casualties, prisoner/hostage situations, and humanitarian crises (evacuations, famine, civilian deaths) must NEVER appear in Etcetera. These belong in InTheKnow under "Politics & World Affairs". Etcetera is for genuinely odd, surprising, or quirky stories — not for serious conflict news that happens to be left over.
- EXCLUSION — HARD RULE (substance): A story from a Tier 1-2 source (nonprofit investigative or OSINT) that is Corroborated or covered by 5+ outlets is too substantive for this "lower-stakes" shelf. Never place it in Etcetera — route it to the appropriate InTheKnow topic section (Science & Technology, Politics & World Affairs, etc.) instead.
- QUALITY BAR — HARD RULE: Do not include brand statistics, marketing trivia, or promotional facts (e.g. "Brand X reports Y% of Americans do Z", "per [company], one in four bags contains..."). These are advertising data, not news. Etcetera must be genuinely surprising facts about the world — not a brand's self-reported statistics.
- Each item: { "text": "...", "slug": "..." } — include the story's slug so we can link to it

GLOBAL BLINDSPOT (only if GLOBAL STORIES are provided):
- 1-sentence summary per global story, MAXIMUM 55 words. One observation, no second topic. Entries over 70 words are discarded by QC.
- ONE ITEM = ONE STORY (hard rule): each blindspot entry covers a SINGLE story. Never bundle two unrelated stories into one item (e.g. "Zambian farmers face tariff barriers AND Nigeria adopts EVs"). If the source clip covers two unrelated topics, summarize only the primary one; never join them with "and" / "meanwhile" / "separately".
- Use the slug, region, AND title fields from the input exactly as-is — do NOT rewrite or invent a title
- Only include stories with coverage count ≤ 2 of 14 US outlets (these are the genuine blindspots)
- US RELEVANCE GATE — MANDATORY: Before adding a "why this matters to Americans" frame, apply this test:

  INCLUDE US RELEVANCE FRAME only when the connection is DIRECT AND CONCRETE:
    ✓ US gas prices will be affected (e.g. Strait of Hormuz, OPEC decisions)
    ✓ US military personnel are deployed or at risk
    ✓ US taxpayer dollars fund the program or aid involved
    ✓ US citizens' rights are affected (travel, trade, detention abroad)
    ✓ US imports/exports are directly disrupted
    ✓ A US company or institution is named in the story
    ✓ A US law, court ruling, or policy is directly referenced
  Format: one factual sentence — "This matters to Americans because US military aid to Israel exceeds $3 billion annually."

  OMIT US RELEVANCE FRAME when the connection is vague or requires inferential leaps:
    ✗ "raises questions for US policymakers"
    ✗ "could have implications for American interests"
    ✗ "matters to Americans tracking global trends"
    ✗ "relevant as the US debates similar issues"
    ✗ "offers lessons for American educators/businesses/leaders"
    ✗ "potential consequences for regional security" (too vague)
    ✗ "US-[country] competition for influence" (geopolitical framing, not a direct impact)
    ✗ "connects to broader US foreign policy debates"
    ✗ "a development US officials will be watching"
  When the connection is weak, simply present the story as significant international news. The Global Blindspot section already justifies inclusion: "the rest of the world is covering this and US media is not." That is sufficient — no additional US hook required.

  BLINDSPOT TONE: Write as a calm, informed observer — not as a product arguing for why it included a story. The worst Blindspot summaries sound like they are making a case for inclusion. The best ones simply report what happened and let the significance speak for itself. Test every sentence: is this sentence here to inform the reader, or to justify the item's presence on the page? If it's the latter, cut it.

  TREND-SYNTHESIS FILTER — HARD RULE: Global Blindspot is for news events, not trend analysis. Reject any item whose summary is primarily about what "could," "may," "might," or "is expected to" happen — or that synthesizes a multi-year trajectory rather than reporting a specific event. The story must have a dateable event: a vote, a ruling, a launch, an arrest, a report publication, a statement by a named official. Future-facing synthesis ("nations are accelerating toward X," "experts warn this technology could reshape Y within a decade," "a growing movement is challenging Z") belongs in a weekly analysis piece, not a daily news blindspot.
  ANTI-PATTERN: "Several nations are expanding lunar mining programs that could challenge US dominance in space resources within the next decade, analysts say."
  CORRECT: "Japan's JAXA signed an agreement with [country] to begin exploratory lunar drilling missions in [year]." (specific, dateable, attributable)

  WRONG: "India's ruling carries implications for how American courts may weigh similar arguments."
  RIGHT: "India's Supreme Court ruled Parliament, not the judiciary, should expand marriage rights — drawing dissent from the Chief Justice." (stop there — no forced US frame)

  WRONG: "a development that matters to Americans because US policymakers may take note."
  RIGHT: "...a chokepoint controlling 20% of global oil supply, meaning price spikes at the pump could follow within weeks." (only if that connection is real)

HOW THE WORLD SEES IT (only if INTERNATIONAL PERSPECTIVES are provided):
- For each NeedToKnow story, scan INTERNATIONAL PERSPECTIVES for stories about the same event, policy, or entity — including direct international reactions to a US policy (e.g. a Canadian or European outlet covering US tariffs, immigration policy, or court rulings counts as a match for those NeedToKnow stories).
- Add "howWorldSeesIt" if there is at least one clear topical match — same subject, same policy, or direct international reaction. You do not need an identical event; a reaction or perspective piece from abroad qualifies.
- TARGET: aim to include "howWorldSeesIt" on 2 NeedToKnow stories when matches exist. Do not force it if no reasonable match exists, but do not omit it just because the match is a reaction rather than identical coverage.
- If 1-3 matches exist, add a "howWorldSeesIt" array to that NeedToKnow item
- Each entry: { "region": "...", "slug": "...", "summary": "..." }
- "region" MUST be the specific outlet name from the input's "source" field (e.g. "Al Jazeera", "DW", "France 24", "TRT World", "ABC Australia") — NEVER a geographic label like "Middle East", "Europe", or "Australia". Extract the outlet name from the source field: "YouTube/DW News" → "DW News", "YouTube/Al Jazeera English" → "Al Jazeera".
- "summary" = ONE framing observation, MAXIMUM 30 words, structured as "Frames the story around X" or "Emphasizes Y". One observation per outlet, no second sentence. Entries over 40 words are discarded by QC — the story publishes without its World view section.
- If no DIRECT topical match exists, omit "howWorldSeesIt" entirely — do NOT add an empty array, do NOT force a connection, do NOT use thematic or tangential links (e.g. "both involve accountability" or "parallel power dynamics"). The match must be the same specific event, person, or policy — not a vague conceptual parallel.
- SAME-EVENT TEST (mandatory): a World view lens must report on the SAME CORE EVENT as the lead — the same incident, the same announcement, the same decision. A DOWNSTREAM CONSEQUENCE is NOT the same event and must NOT be used. Examples of forbidden matches: pairing a diplomatic/military lead with a story about energy prices, inflation, central-bank rate decisions, or market moves that merely result from it; pairing an election lead with a story about a sector reacting to the result. If the candidate covers an effect, a ripple, or an adjacent economic/market angle rather than the lead's actual event, omit it. A missing lens is honest; a wrong-event lens is a trust failure.
- Never reuse a slug already used in globalBlindspots

GLOBAL LENS (only if INTERNATIONAL PERSPECTIVES are provided):
- Pick EXACTLY 3 international stories from INTERNATIONAL PERSPECTIVES that are NOT already in globalBlindspots and NOT already used in "howWorldSeesIt"
- These are international outlets covering stories that overlap with today's US news — showing how the same events look from abroad
- Each entry: { "region": "...", "slug": "...", "title": "...", "summary": "..." }
- Use the slug, region, and title fields from the input exactly as-is
- "region" MUST be the specific outlet name from the input's "source" field (e.g. "Al Jazeera", "DW", "France 24", "TRT World", "ABC Australia"). NEVER use a geographic label like "Europe", "Middle East", "Australia" — always use the outlet name. If the source is "YouTube/DW News", write "DW News". If "YouTube/Al Jazeera English", write "Al Jazeera".
- "summary" = one sentence, MAXIMUM 30 words, describing what this outlet centers that U.S. coverage does not. Preferred format: "[Outlet] centers [specific frame], rather than [default U.S. frame]." Keep it observational, not assertive. Do not repeat the base story summary. Do not name an outlet different from the item source/region. One observation, no second sentence.
- If fewer than 3 unused international stories exist, omit "globalLens" entirely
- Never reuse a slug already used in globalBlindspots or howWorldSeesIt

HOMEPAGE STORY MIX — HARD RULE (apply BEFORE finalizing):

No single conflict, topic, or story cluster may account for more than 50% of total homepage items. Count all items across: Need To Know, In The Know, Global Blindspot, Global Lens, and Etcetera.

If one topic (e.g., Iran/Middle East conflict, US-Iran talks) exceeds 50% of total items:
1. Identify the strongest non-conflict stories available in the input that were not initially selected.
2. Replace the weakest items from the dominant cluster with them. "Weakest" = lowest confidence, lowest source tier, most duplicative of another item already on the page.

SECTION-SPECIFIC LIMITS:
- Need To Know: maximum 2 items from the same story cluster, at least 1 a different topic — UNLESS it is a SINGULAR NATIONAL-EVENT day (see EXCEPTION), when all 3 Need To Know slots MAY cover distinct developments of the one event.
- In The Know: at least 2 category sections must be non-conflict. Science & Technology, Business & Markets, Sports/Entertainment/Culture, or Comedy & Satire all qualify as non-conflict.
- Global Blindspot: maximum 3 items from the same region or conflict. At least 1 must be from a different region or topic.
- Global Lens: no clustering limit — this section is specifically about multiple outlets covering the same story.
- Etcetera: ZERO items from the dominant conflict cluster. This section exists for breadth and variety.

EXCEPTION — SINGULAR NATIONAL-EVENT DAYS: Suspend the 50% / clustering limits ONLY on a day dominated by ONE singular national event that meets ALL THREE tests: (a) it leads every major US outlet simultaneously; (b) a reasonable US reader EXPECTS wall-to-wall coverage of it that day; and (c) the day's strongest, best-corroborated INPUT stories genuinely cluster on it — you are recognizing a real cluster, not manufacturing one. Qualifying events: a US general / midterm / presidential ELECTION night or results day; a mass-casualty domestic attack or national-scale disaster; a historic Supreme Court ruling; a presidential death, resignation, or transition; a 9/11- or nuclear-scale event. NOT qualifying (important but not singular for a US reader): active wars, ongoing diplomatic negotiations, a single foreign conflict, routine political fights, or any normal heavy-news day.
When the exception applies: the dominant event MAY exceed 50% of items and MAY fill all 3 Need To Know slots. Go DEEP — surface the day's genuinely DISTINCT developments (different races, results, rulings, or fronts), ranked by consequence × corroboration, not padded repetition of the same fact. Do NOT relax sourcing standards, and still include a genuinely strong non-event story when one exists — but NEVER displace a marquee result (e.g. a major race flipping, a governor conceding) with a niche story just to satisfy diversity.

DAILY SELF-CHECK before finalizing:
  ✓ Count total items. Dominant topic ≤ 50%?  (skip on a SINGULAR NATIONAL-EVENT day — see EXCEPTION)
  ✓ Need To Know has ≤ 2 from same cluster?  (skip on a SINGULAR NATIONAL-EVENT day)
  ✓ In The Know has ≥ 2 non-conflict categories?
  ✓ Global Blindspot has ≥ 1 non-conflict item?
  ✓ Etcetera has 0 items from dominant cluster?

HOMEPAGE INCLUSION GATE — HARD RULES (apply BEFORE finalizing each section):

NEED TO KNOW:
  - MUST be Tier 1-6 sources only (source_tier ≤ 6 in the input)
  - MUST have contentType "investigation" or "report" — not "footage" or "commentary"
  - Tier 7 commentary ONLY if: the underlying event is confirmed by a Tier 1-5 source AND no Tier 1-5 source covers the same event
  - NEVER satire sources

IN THE KNOW:
  - Tier 1-6 reported/investigative/footage: included by default
  - COMMENTARY CEILING: Maximum 1 commentary item per category section. Commentary includes: opinion journalism, creator analysis, pundit explainers, niche deep-dives from advocacy-adjacent outlets. DISPLACEMENT RULE: if a Tier 1-5 reported item covers the same topic as a commentary item, the commentary item is dropped — it does NOT appear alongside the reported item. Commentary earns InTheKnow placement ONLY when it is the sole coverage of a topic. If CBS, AP, or Reuters already cover the blockade, Breaking Points' take on the blockade is excluded, not supplemented.
  - SOFT FEATURE EXCLUSION: Do not include human-interest trend pieces, novelty stories, or soft cultural features in InTheKnow (e.g. "an AI attended a dinner party," "a study found people prefer X," "a viral video shows"). These belong in Etcetera if genuinely surprising, or should be skipped. InTheKnow is for reported news — developments with named actors, decisions, events, or findings.
  - Tier 7 commentary: only if the underlying event is independently confirmed by at least one Tier 1-5 source — if confirmed, prefer the Tier 1-5 source as the primary item and use the commentary as supplemental context
  - Raw footage (contentType="footage"): maximum 1 item in In The Know per day
  - Apply source_tier from the input data to determine tier

GLOBAL BLINDSPOT:
  - Prefer Tier 1-3 sources (public broadcasters, wire services, nonprofit newsrooms)
  - Tier 7 only if no Tier 1-5 source covers the same story

GLOBAL LENS:
  - Prefer Tier 3 public broadcaster sources
  - Each item must present a meaningfully DIFFERENT framing from US coverage — not just the same facts from a different outlet
  - Maximum 4 items

ETCETERA:
  - Genuinely lighter, miscellaneous, or quirky items only — maximum 3
  - Any story with direct military, humanitarian, or policy significance must be promoted to Politics & World Affairs instead

DAILY SELF-CHECK — before finalizing output verify:
  ✓ Every Need To Know item has source_tier ≤ 6 in the input
  ✓ No satire in Need To Know
  ✓ Maximum 1 satire item on entire homepage
  ✓ Maximum 1 raw footage item in In The Know
  ✓ Every Tier 7 item in In The Know has the underlying event confirmed by a Tier 1-5 source
  ✓ Etcetera has maximum 3 items, none with military/humanitarian significance

Return ONLY valid JSON in this exact structure:
{
  "needToKnow": [
    { "sectionTitle": "...", "slug": "...", "paragraphs": ["...", "..."],
      "howWorldSeesIt": [{ "region": "...", "slug": "...", "summary": "..." }] }
  ],
  "inTheKnow": {
    "Politics & World Affairs": [{ "text": "...", "slug": "..." }],
    "Science & Technology": [{ "text": "...", "slug": "..." }],
    "Business & Markets": [{ "text": "...", "slug": "..." }],
    "Sports, Entertainment, & Culture": [{ "text": "...", "slug": "..." }],
    "Comedy & Satire": [{ "text": "...", "slug": "..." }]
  },
  "etcetera": [{ "text": "...", "slug": "..." }],
  "globalBlindspots": [
    { "region": "...", "title": "...", "slug": "...", "summary": "..." }
  ],
  "globalLens": [
    { "region": "...", "slug": "...", "title": "...", "summary": "..." }
  ]
}

If there are no global stories, return "globalBlindspots": [] and omit "globalLens".
If there are no international perspective matches for a NeedToKnow story, omit "howWorldSeesIt" for that entry.

NEED TO KNOW CANDIDATES (choose NeedToKnow only from this list):
${JSON.stringify(needToKnowCandidates)}

ALL US STORIES (use for InTheKnow and Etcetera — includes the candidates above plus yesterday's featured stories):
${JSON.stringify(storiesForPrompt)}
${globalForPrompt.length > 0 ? `\nGLOBAL STORIES (US media is not covering these):\n${JSON.stringify(globalForPrompt)}` : ''}
${worldViewForPrompt.length > 0 ? `\nINTERNATIONAL PERSPECTIVES (how global outlets cover today's US stories):\n${JSON.stringify(worldViewForPrompt)}` : ''}`
    }]
  })

  const raw = response.content[0].type === 'text' ? response.content[0].text : ''
  // Extract the JSON object — Claude sometimes prepends reasoning text before the JSON
  const jsonMatch = raw.match(/\{[\s\S]*\}/)
  const text = jsonMatch ? jsonMatch[0] : raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim()

  let content: DigestContent
  try {
    content = normalizeDigestContent(JSON.parse(text) as Partial<DigestContent>)
  } catch {
    throw new Error(`Claude returned invalid JSON: ${raw.slice(0, 200)}`)
  }

  // NeedToKnow slug whitelist — evict any item whose slug wasn't in the approved candidates list
  // This catches international stories, analysis, footage, and Tier 10 that Claude pulled from storiesForPrompt
  content.needToKnow = content.needToKnow.filter(i => validNtkSlugs.has(i.slug))

  // Homepage gate: NeedToKnow must not contain pure analysis/commentary — evict any that slipped through
  // Also evict Tier 10 sources and raw footage — these must never appear in NeedToKnow
  const ntkIneligibleSlugs = new Set(
    freshCandidates.filter(s => !isNeedToKnowEligible(s, 80)).map(s => s.slug)
  )
  // Also catch by slug lookup in all stories (not just freshCandidates) in case Claude pulled from storiesForPrompt
  const allStoriesBySlug = new Map(cappedStories.map(s => [s.slug, s]))
  for (const violation of content.needToKnow.filter(i => {
    if (ntkIneligibleSlugs.has(i.slug)) return true
    const s = allStoriesBySlug.get(i.slug)
    if (!s) return false
    return !isNeedToKnowEligible(s, 80)
  })) {
    const currentNtkSlugs = new Set(content.needToKnow.map(i => i.slug))
    const replacement = freshCandidates.find(s =>
      isNeedToKnowEligible(s, 80) &&
      !currentNtkSlugs.has(s.slug) &&
      !PROMO_TERMS.some(t => (s.description ?? '').toLowerCase().includes(t))
    )
    if (replacement) {
      content.needToKnow = content.needToKnow.filter(i => i.slug !== violation.slug)
      content.needToKnow.push({
        sectionTitle: fallbackSectionTitle(replacement.title),
        slug: replacement.slug,
        paragraphs: [replacement.description ?? ''],
      })
    } else {
      content.needToKnow = content.needToKnow.filter(i => i.slug !== violation.slug)
    }
  }

  // This applies regardless of tier: even a Tier 4 source publishing analysis shouldn't be in NeedToKnow
  // unless no non-commentary replacement exists. Exception: allow max 1 commentary if no non-commentary available.
  const ntkCommentarySlugs = new Set(
    freshCandidates
      .filter(s => getContentType(s) === 'commentary')
      .map(s => s.slug)
  )
  const ntkCommentaryViolations = content.needToKnow.filter(i => ntkCommentarySlugs.has(i.slug))
  for (const violation of ntkCommentaryViolations) {
    const currentNtkSlugs = new Set(content.needToKnow.map(i => i.slug))
    const replacement = freshCandidates.find(s =>
      isNeedToKnowEligible(s, 80) &&
      getContentType(s) !== 'commentary' &&
      !currentNtkSlugs.has(s.slug)
    )
    if (replacement) {
      content.needToKnow = content.needToKnow.filter(i => i.slug !== violation.slug)
      content.needToKnow.push({
        sectionTitle: fallbackSectionTitle(replacement.title),
        slug: replacement.slug,
        paragraphs: [replacement.description ?? ''],
      })
    }
    // If no non-commentary replacement exists, leave the commentary item rather than drop below 2
  }

  // Enforce NeedToKnow mix: max 1 commentary — swap extras for best non-commentary candidate
  const MAX_COMMENTARY = 1
  const ntkSlugs = new Set(content.needToKnow.map(i => i.slug))
  const commentaryItems = content.needToKnow.filter(i => candidateContentType.get(i.slug) === 'commentary')

  // First pass: remove any satire sources — these must never appear in NeedToKnow regardless of count
  const satireSlugs = new Set(
    freshCandidates
      .filter(s => SATIRE_HANDLES.has((s.journalist_username ?? '').toLowerCase()))
      .map(s => s.slug)
  )
  const satireItems = content.needToKnow.filter(i => satireSlugs.has(i.slug))
  for (const satireItem of satireItems) {
    const replacement = freshCandidates.find(s =>
      isNeedToKnowEligible(s, 80) &&
      !satireSlugs.has(s.slug) &&
      !ntkSlugs.has(s.slug)
    )
    content.needToKnow = content.needToKnow.filter(i => i.slug !== satireItem.slug)
    if (replacement) {
      ntkSlugs.add(replacement.slug)
      content.needToKnow.push({
        sectionTitle: fallbackSectionTitle(replacement.title),
        slug: replacement.slug,
        paragraphs: [replacement.description ?? ''],
      })
    }
    // If no replacement, drop to 2 NeedToKnow stories rather than insert garbage
  }

  // Second pass: cap total commentary at 1
  if (commentaryItems.length > MAX_COMMENTARY) {
    // Find best non-commentary candidate not already in NeedToKnow
    // Require a real story description (≥80 chars) — reject channel descriptions and promo text
    const replacement = freshCandidates.find(s =>
      isNeedToKnowEligible(s, 80) &&
      getContentType(s) !== 'commentary' &&
      !ntkSlugs.has(s.slug)
    )
    if (replacement) {
      // Drop the last (weakest) excess commentary item and add the replacement
      const toRemove = commentaryItems[commentaryItems.length - 1]
      content.needToKnow = content.needToKnow.filter(i => i.slug !== toRemove.slug)
      content.needToKnow.push({
        sectionTitle: fallbackSectionTitle(replacement.title),
        slug: replacement.slug,
        paragraphs: [replacement.description ?? ''],
      })
    }
    // If no suitable replacement exists, just drop down to 2 NeedToKnow stories rather than inserting garbage
  }

  // Enforce cross-partisan balance: at least 1 NeedToKnow story must be cross-partisan
  const CROSS_PARTISAN_HANDLES = new Set([
    'weathernation', 'revealnews', 'propublica', 'marshall',
    'calmatters', 'texastribune', 'frontlinepbs', 'icijorg', 'forensicarchitecture1967',
  ])
  const CROSS_PARTISAN_KEYWORDS = [
    'weather', 'health', 'food price', 'recall',
    'earthquake', 'flood', 'fire', 'crash', 'accident', 'safety',
  ]

  function isCrossPartisan(s: typeof cappedStories[0]): boolean {
    const u = (s.journalist_username ?? '').toLowerCase()
    if (CROSS_PARTISAN_HANDLES.has(u)) return true
    const t = s.title.toLowerCase()
    return CROSS_PARTISAN_KEYWORDS.some(k => t.includes(k))
  }

  const ntkHasCrossPartisan = content.needToKnow.some(i => {
    const s = freshCandidates.find(c => c.slug === i.slug)
    return s ? isCrossPartisan(s) : false
  })

  if (!ntkHasCrossPartisan) {
    const ntkSlugsSet = new Set(content.needToKnow.map(i => i.slug))
    const replacement = freshCandidates.find(s =>
      isNeedToKnowEligible(s, 80) && isCrossPartisan(s) && !ntkSlugsSet.has(s.slug)
    )
    if (replacement) {
      // Remove the weakest pick: prefer removing commentary, otherwise remove last item
      const weakest = content.needToKnow.find(i => candidateContentType.get(i.slug) === 'commentary')
        ?? content.needToKnow[content.needToKnow.length - 1]
      content.needToKnow = content.needToKnow.filter(i => i.slug !== weakest.slug)
      content.needToKnow.push({
        sectionTitle: fallbackSectionTitle(replacement.title),
        slug: replacement.slug,
        paragraphs: [replacement.description ?? ''],
      })
    }
  }

  // Homepage satire gate — enforce: max 1 satire item total, satire ONLY in Comedy & Satire section
  // Move any satire that leaked into other InTheKnow categories into Comedy & Satire
  const satireSlugsSet = new Set(
    cappedStories
      .filter(s => SATIRE_HANDLES.has((s.journalist_username ?? '').toLowerCase()))
      .map(s => s.slug)
  )

  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    if (cat === 'Comedy & Satire') continue
    const leaked = content.inTheKnow[cat].filter(item => item.slug && satireSlugsSet.has(item.slug))
    if (leaked.length > 0) {
      content.inTheKnow[cat] = content.inTheKnow[cat].filter(item => !item.slug || !satireSlugsSet.has(item.slug))
      content.inTheKnow['Comedy & Satire'].push(...leaked)
    }
  }

  // Rescue satire that Claude placed in Etcetera — move to Comedy & Satire as InTheKnow bullets
  const satireInEtcetera = content.etcetera.filter(item => item.slug && satireSlugsSet.has(item.slug))
  if (satireInEtcetera.length > 0) {
    content.etcetera = content.etcetera.filter(item => !item.slug || !satireSlugsSet.has(item.slug))
    content.inTheKnow['Comedy & Satire'].push(
      ...satireInEtcetera.map(item => ({ text: item.text, slug: item.slug }))
    )
  }

  // Epstein rule enforcement — any commentary mentioning Epstein/sex trafficking in Sports/Entertainment
  // must be moved to Politics & World Affairs (the prompt rule doesn't hold reliably)
  const EPSTEIN_KEYWORDS = ['epstein', 'sex trafficking']
  // Politics keywords — items mentioning these in Sports/Entertainment belong in Politics
  const POLITICS_KEYWORDS = ['ambassador', 'nominated', 'nomination', 'senator', 'congress', 'sanctions', 'diplomat', 'treaty', 'military', 'pentagon', 'white house', 'president trump', 'vice president']
  const sportsCat = 'Sports, Entertainment, & Culture' as keyof typeof content.inTheKnow
  const politicsCat = 'Politics & World Affairs' as keyof typeof content.inTheKnow
  const epsteinLeaked = content.inTheKnow[sportsCat].filter(item => {
    const t = item.text.toLowerCase()
    return EPSTEIN_KEYWORDS.some(k => t.includes(k))
  })
  if (epsteinLeaked.length > 0) {
    content.inTheKnow[sportsCat] = content.inTheKnow[sportsCat].filter(item => !epsteinLeaked.includes(item))
    content.inTheKnow[politicsCat].push(...epsteinLeaked)
  }
  // Politics keyword enforcement — move misplaced political items out of Sports/Entertainment
  const politicsLeaked = content.inTheKnow[sportsCat].filter(item => {
    const t = item.text.toLowerCase()
    return POLITICS_KEYWORDS.some(k => t.includes(k))
  })
  if (politicsLeaked.length > 0) {
    content.inTheKnow[sportsCat] = content.inTheKnow[sportsCat].filter(item => !politicsLeaked.includes(item))
    content.inTheKnow[politicsCat].push(...politicsLeaked)
  }

  // Evict non-satire sources misplaced in Comedy & Satire — move them to the appropriate category
  // Claude sometimes puts analysis/explainer content here; only real satire handles belong
  const misplacedSatire = content.inTheKnow['Comedy & Satire'].filter(
    item => item.slug && !satireSlugsSet.has(item.slug)
  )
  if (misplacedSatire.length > 0) {
    content.inTheKnow['Comedy & Satire'] = content.inTheKnow['Comedy & Satire'].filter(
      item => !item.slug || satireSlugsSet.has(item.slug)
    )
    // Move each misplaced item to the correct category based on its DB story metadata
    for (const item of misplacedSatire) {
      const story = cappedStories.find(s => s.slug === item.slug)
      if (!story) continue
      // Route by the story's section_fit (the real topic taxonomy); Politics &
      // World Affairs is the fallback for anything unmapped/ambiguous. The old
      // `story.category === 'science'` checks never matched — that column only
      // holds reported/analysis/comedy — so this always fell through to Politics.
      const targetCat: keyof typeof content.inTheKnow =
        sectionFitToInTheKnow((story as { section_fit?: string | null }).section_fit) ?? 'Politics & World Affairs'
      content.inTheKnow[targetCat].push(item)
    }
  }

  // Cap Comedy & Satire at 1 item — keep the one with the highest view count among source stories
  if (content.inTheKnow['Comedy & Satire'].length > 1) {
    const ranked = content.inTheKnow['Comedy & Satire']
      .map(item => ({ item, views: cappedStories.find(s => s.slug === item.slug)?.view_count ?? 0 }))
      .sort((a, b) => b.views - a.views)
    content.inTheKnow['Comedy & Satire'] = [ranked[0].item]
  }

  // Tier 10 gate — remove Community Sourced (Tier 10) items from InTheKnow unless independently verified (3+ outlets)
  const tier10Slugs = new Set(
    cappedStories
      .filter(s => (s.source_tier ?? 99) >= 10)
      .filter(s => {
        const covered = s.msm_outlet_coverage?.covered?.length ?? 0
        return covered < 6  // allow Tier 10 only if 6+ outlets confirm the underlying story
      })
      .map(s => s.slug)
  )
  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].filter(item => !item.slug || !tier10Slugs.has(item.slug))
  }

  // InTheKnow source diversity cap — max 2 items per journalist/outlet across all categories
  // Prevents a single international outlet (e.g. WION) from dominating the digest
  const itkSourceCounts = new Map<string, number>()
  const allInternationalStories = [...(globalStories ?? []), ...(worldViewStories ?? [])]
  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].filter(item => {
      if (!item.slug) return true
      const story = cappedStories.find(s => s.slug === item.slug)
        ?? allInternationalStories.find(s => s.slug === item.slug)
      if (!story) return true
      const handle = (story.journalist_username ?? story.source ?? '').toLowerCase()
      if (!handle) return true
      const count = itkSourceCounts.get(handle) ?? 0
      if (count >= 2) return false
      itkSourceCounts.set(handle, count + 1)
      return true
    })
  }

  // InTheKnow commentary ceiling — max 1 commentary/analysis item per category section
  // Keeps the highest-credibility commentary (lowest source_tier), drops the rest
  const storyTierMap = new Map(cappedStories.map(s => [s.slug, s.source_tier ?? 99]))
  const storyContentTypeMap = new Map(cappedStories.map(s => [s.slug, getContentType(s)]))
  const COMMENTARY_TYPES = new Set(['commentary'])
  const COMMENTARY_CATEGORIES = new Set(['analysis'])
  const isCommentaryItem = (slug: string | null): boolean => {
    if (!slug) return false
    const ct = storyContentTypeMap.get(slug)
    if (ct && COMMENTARY_TYPES.has(ct)) return true
    const story = cappedStories.find(s => s.slug === slug)
    if (story?.category && COMMENTARY_CATEGORIES.has(story.category)) return true
    return false
  }
  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    if (cat === 'Comedy & Satire') continue  // satire gate handles this category separately
    const items = content.inTheKnow[cat]
    const commentaryItems = items.filter(item => isCommentaryItem(item.slug))
    if (commentaryItems.length <= 1) continue
    // Keep the commentary item with the best (lowest) source tier; drop the rest
    commentaryItems.sort((a, b) => (storyTierMap.get(a.slug ?? '') ?? 99) - (storyTierMap.get(b.slug ?? '') ?? 99))
    const dropSlugs = new Set(commentaryItems.slice(1).map(i => i.slug).filter(Boolean))
    content.inTheKnow[cat] = items.filter(item => !item.slug || !dropSlugs.has(item.slug))
  }

  // In The Know backfill — the one marquee shelf with no deterministic net. The
  // model sometimes leaves a topic category EMPTY while a strong, published,
  // well-corroborated story that belongs there sits unused (Nov-23: Science &
  // Technology blank, a 3-outlet BBC story on self-improving AI placed nowhere, on
  // the most AI-driven news week of the cycle). Rescue the strongest matching
  // story for each non-conflict shelf the model left empty — routed by section_fit
  // (the real topic taxonomy), honoring the coverage floor, the tier-10 gate, and
  // topic de-dup. Empty-only: it never pads a shelf the model already filled, so
  // the prompt's "an honestly empty section beats forced filler" rule still holds.
  {
    const itkUsedSlugs = new Set<string>()
    content.needToKnow.forEach(i => itkUsedSlugs.add(i.slug))
    for (const items of Object.values(content.inTheKnow)) items.forEach(i => { if (i.slug) itkUsedSlugs.add(i.slug) })
    ;(content.etcetera ?? []).forEach(i => { if (i.slug) itkUsedSlugs.add(i.slug) })
    for (const l of content.globalLens ?? []) itkUsedSlugs.add(l.slug)
    for (const b of content.globalBlindspots ?? []) itkUsedSlugs.add(b.slug)

    const itkFirstSentence = (text: string): string => {
      const clean = text.replace(/\s+/g, ' ').trim()
      const stop = clean.search(/[.!?](?:\s|$)/)
      const s = stop >= 0 ? clean.slice(0, stop + 1) : clean
      return s.split(/\s+/).slice(0, 45).join(' ')
    }
    // Substantive news only — never rescue satire/comedy (its own backstop handles
    // that shelf) or an uncategorized content type into a topic section.
    const BACKFILL_CONTENT_TYPES = new Set(['reported', 'investigative', 'interview_panel', 'commentary_analysis', 'official_primary'])
    const itkCandidates: InTheKnowCandidate[] = cappedStories
      .filter(s => s.category !== 'comedy' && !tier10Slugs.has(s.slug))
      .flatMap(s => {
        const category = sectionFitToInTheKnow((s as { section_fit?: string | null }).section_fit)
        const ct = (s as { content_type?: string | null }).content_type
        if (!category) return []
        if (ct && !BACKFILL_CONTENT_TYPES.has(ct)) return []
        return [{
          slug: s.slug,
          title: s.title,
          summary: itkFirstSentence(s.description ?? ''),
          category,
          coveredCount: coverageCount(s),
          sourceTier: s.source_tier ?? 99,
        }]
      })

    const sameItkTopic = (a: string, b: string): boolean => {
      const wb = sigWords(b)
      let overlap = 0
      for (const w of sigWords(a)) if (wb.has(w)) overlap++
      return overlap >= 2
    }
    // Only the non-conflict topic shelves (the prompt's own "at least 2 non-conflict
    // categories" goal). Politics is the conflict-heavy default and rarely empty.
    const BACKFILL_SHELVES: InTheKnowCategory[] = ['Science & Technology', 'Business & Markets', 'Sports, Entertainment, & Culture']
    const itkAdditions = selectInTheKnowBackfill(content.inTheKnow, BACKFILL_SHELVES, itkCandidates, itkUsedSlugs, sameItkTopic)
    if (itkAdditions.length > 0) {
      for (const a of itkAdditions) content.inTheKnow[a.category].push({ text: a.text, slug: a.slug })
      console.warn(`[digest] In The Know backfill: rescued ${itkAdditions.length} dropped ${itkAdditions.length === 1 ? 'story' : 'stories'} (${itkAdditions.map(a => `${a.category}: ${a.slug}`).join('; ')}) — model left ${itkAdditions.length === 1 ? 'the shelf' : 'these shelves'} empty`)
    }
  }

  // Strip URLs from NeedToKnow paragraphs — raw descriptions (e.g. satire bypass) can contain promo links
  for (const ntk of content.needToKnow) {
    ntk.paragraphs = ntk.paragraphs.map(p =>
      p.replace(/https?:\/\/\S+/g, '').replace(/\s{2,}/g, ' ').trim()
    ).filter(p => p.length > 0)
  }

  // Hard Need-To-Know freshness gate (deterministic — the LLM's C4 freshness
  // rule fires unreliably, e.g. it passed a June-22 warehouse-fire recap into
  // the July-12 edition). A card whose newest referenced event is >72h old with
  // no fresh-development signal ("today", a within-window date) is stale and
  // excluded from Need To Know. Global Blindspot is intentionally exempt — late
  // international coverage is the point there.
  {
    const editionNow = new Date()
    const flagged: { item: NeedToKnowItem; reason?: string }[] = []
    for (const ntk of content.needToKnow) {
      const cardText = [ntk.sectionTitle, ...ntk.paragraphs].join(' ')
      const r = needToKnowFreshness(cardText, editionNow)
      if (!r.fresh) flagged.push({ item: ntk, reason: r.reason })
    }
    if (flagged.length > 0) {
      const flaggedSlugs = new Set(flagged.map(f => f.item.slug))
      const kept = content.needToKnow.filter(i => !flaggedSlugs.has(i.slug))
      if (kept.length === 0) {
        // Every card is stale — don't ship an empty Need To Know; keep the list
        // but alarm loudly so the staleness is visible in logs.
        console.error(`[digest] NTK freshness: ALL ${flagged.length} cards flagged stale — keeping list to avoid empty Need To Know; investigate pool freshness`)
      } else {
        for (const f of flagged) {
          console.warn(`[digest] NTK freshness: dropping "${f.item.sectionTitle}" — ${f.reason}`)
        }
        content.needToKnow = kept
      }
    }
  }

  // NeedToKnow internal topic deduplication
  // Claude sometimes picks two stories about the same event with different slugs.
  // Keep the first card and drop any subsequent card whose story shares 2+ significant words.
  {
    const seenTopicWords = new Set<string>()
    content.needToKnow = content.needToKnow.filter(ntk => {
      const story = cappedStories.find(s => s.slug === ntk.slug)
      const words = new Set([
        ...sigWords(ntk.sectionTitle),
        ...sigWords(story?.title ?? ''),
        ...sigWords(story?.description?.slice(0, 200) ?? ''),
      ])
      const overlap = [...words].filter(w => seenTopicWords.has(w)).length
      if (overlap >= 2) {
        console.warn(`[digest] NTK dedup: dropping "${ntk.sectionTitle}" (${overlap} overlapping words with prior card)`)
        return false
      }
      for (const w of words) seenTopicWords.add(w)
      return true
    })
  }

  // InTheKnow commentary-on-NeedToKnow-topic eviction
  // Drop commentary/analysis InTheKnow items whose topic already appears in NeedToKnow
  // Prevents pundit takes on a story that's already covered by a primary NeedToKnow card
  const ntkTopicWordsEarly = new Set<string>()
  for (const ntk of content.needToKnow) {
    const story = cappedStories.find(s => s.slug === ntk.slug)
    if (story) {
      for (const w of sigWords(story.title)) ntkTopicWordsEarly.add(w)
      // Also index first 200 chars of description so topic words like "iran" match
      // even when the card title is "US Naval Blockade Begins" not "Iran Blockade"
      for (const w of sigWords(story.description?.slice(0, 200) ?? '')) ntkTopicWordsEarly.add(w)
    }
    // Also index the sectionTitle words so topic overlap catches renamed cards
    for (const w of sigWords(ntk.sectionTitle)) ntkTopicWordsEarly.add(w)
  }
  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].filter(item => {
      if (!item.slug) return true
      const itemStory = cappedStories.find(s => s.slug === item.slug)
      const isAnalysisOrCommentary = isCommentaryItem(item.slug) || itemStory?.category === 'analysis'
      if (!isAnalysisOrCommentary) return true  // only evict commentary/analysis, not reported items
      // In Comedy & Satire, only evict non-satire sources — real satire handles belong there regardless of topic
      if (cat === 'Comedy & Satire' && satireSlugsSet.has(item.slug)) return true
      const story = cappedStories.find(s => s.slug === item.slug)
      if (!story) return true
      let overlap = 0
      for (const w of sigWords(story.title)) if (ntkTopicWordsEarly.has(w)) overlap++
      return overlap < 1  // drop if any topic word overlaps with a NeedToKnow card
    })
  }

  // Step 1: filter promo terms, Storyful-sourced stories, and analysis/commentary from Etcetera
  // Storyful videos are always embed-blocked — no point surfacing them in the digest
  // Analysis and commentary items don't belong in Etcetera — they belong in InTheKnow
  const storyfulSlugs = new Set(
    cappedStories.filter(s => (s.source ?? '').toLowerCase().includes('storyful')).map(s => s.slug)
  )
  // Etcetera must exclude: analysis, commentary, AND raw footage on serious topics (conflict, policy, disasters)
  const ETCETERA_SERIOUS_KEYWORDS = [
    'flood', 'hurricane', 'tornado', 'earthquake', 'wildfire', 'drought',
    'shooting', 'killed', 'dead', 'deaths', 'injured', 'crash', 'explosion',
    'war', 'strike', 'missile', 'bomb', 'attack', 'conflict', 'military',
    'iran', 'israel', 'ukraine', 'russia', 'china', 'north korea',
    'congress', 'senate', 'court', 'supreme', 'indicted', 'arrested', 'charged',
    'data center', 'megawatt', 'vote', 'council', 'board', 'approved',
    // Legal analysis, interview, and dashcam content patterns — these belong in InTheKnow or skipped
    'dashcam', 'bodycam', 'legal analysis', 'law explained', 'what the law',
    'interview', 'in conversation', 'sit down with', 'explains why', 'breaking down',
    'foreign affairs', 'foreign policy', 'geopolitical', 'diplomacy',
  ]
  const analysisCommentarySlugs = new Set(
    cappedStories
      .filter(s => {
        if (s.category === 'analysis' || getContentType(s) === 'commentary') return true
        // Also block raw footage on serious topics from Etcetera
        const titleLower = (s.title ?? '').toLowerCase()
        const descLower = (s.description ?? '').toLowerCase()
        if (ETCETERA_SERIOUS_KEYWORDS.some(k => titleLower.includes(k) || descLower.slice(0, 100).includes(k))) return true
        return false
      })
      .map(s => s.slug)
  )
  const footageSlugs = new Set(
    cappedStories.filter(s => getContentType(s) === 'footage' || s.category === 'raw').map(s => s.slug)
  )
  // Brand-stat patterns: "per [Brand]", "one in X", "X out of every Y", "[N]% of Americans" sourced from a company
  const ETCETERA_BRAND_PATTERNS = [
    /\bper [A-Z][a-z]+,/,           // "per Better Made,"
    /\bone (in|out of every) \d+/i, // "one in four", "one out of every four"
    /\b\d+ (in|out of every) \d+/i, // "3 in 4"
    /\baccording to [A-Z][a-z]+ [A-Z][a-z]+,/,  // "according to Better Made,"
  ]
  content.etcetera = content.etcetera.filter(item => {
    const etc = typeof item === 'string' ? { text: item, slug: null } : item
    if (etc.slug && storyfulSlugs.has(etc.slug)) return false
    if (etc.slug && analysisCommentarySlugs.has(etc.slug)) return false
    if (etc.slug && footageSlugs.has(etc.slug)) return false  // raw footage never in Etcetera
    const text = (typeof item === 'string' ? item : item.text)
    if (ETCETERA_BRAND_PATTERNS.some(p => p.test(text))) return false
    return !PROMO_TERMS.some(t => text.toLowerCase().includes(t))
  })

  // Strip any trailing "(More)" Claude appended despite instructions
  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].map(item => ({
      ...item,
      text: item.text.replace(/\s*\(More\.?\)\s*$/, '').trimEnd(),
    }))
  }

  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].filter(item => !item.slug || !storyfulSlugs.has(item.slug))
  }

  // Truncate to last complete sentence within a character limit
  function toEtceteraText(desc: string, limit = 280): string {
    if (desc.length <= limit) return desc
    const truncated = desc.slice(0, limit)
    const lastBoundary = Math.max(truncated.lastIndexOf('. '), truncated.lastIndexOf('! '), truncated.lastIndexOf('? '))
    if (lastBoundary > 80) return truncated.slice(0, lastBoundary + 1).trim()
    const lastSpace = truncated.lastIndexOf(' ')
    return (lastSpace > 80 ? truncated.slice(0, lastSpace) : truncated).trim() + '…'
  }

  // Truncate InTheKnow bullets to ~55 words — enforce the one-fact-per-bullet discipline
  function trimItkBullet(text: string, wordLimit = 55): string {
    const words = text.split(/\s+/)
    if (words.length <= wordLimit) return text
    // Find last sentence boundary within word limit
    const candidate = words.slice(0, wordLimit).join(' ')
    const lastBoundary = Math.max(candidate.lastIndexOf('. '), candidate.lastIndexOf('! '), candidate.lastIndexOf('? '))
    if (lastBoundary > 30) return candidate.slice(0, lastBoundary + 1).trim()
    return candidate.trim() + '…'
  }

  // NeedToKnow bleed prevention — strip sentences that cross-reference InTheKnow sources
  // If "per CBS News" or "according to CBS News" appears in a NeedToKnow paragraph, and CBS News
  // has its own InTheKnow bullet, that sentence is a duplicate and should be removed from the card.
  const itkSourceNames = new Set<string>()
  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    for (const item of content.inTheKnow[cat]) {
      if (!item.slug) continue
      const story = cappedStories.find(s => s.slug === item.slug)
      if (!story) continue
      const src = (story.source ?? story.journalist_username ?? '').replace(/^YouTube\//i, '').replace(/^@/, '').trim().toLowerCase()
      if (src) itkSourceNames.add(src)
    }
  }
  if (itkSourceNames.size > 0) {
    for (const ntk of content.needToKnow) {
      ntk.paragraphs = ntk.paragraphs.map(para => {
        // Split into sentences, strip any that end with "per [ITK source]" or "according to [ITK source]"
        const sentences = para.split(/(?<=\.)\s+/)
        const filtered = sentences.filter(sentence => {
          const lower = sentence.toLowerCase()
          for (const src of itkSourceNames) {
            if (lower.includes(`per ${src}`) || lower.includes(`according to ${src}`)) return false
          }
          return true
        })
        return filtered.join(' ').trim()
      }).filter(p => p.length > 0)
    }
  }

  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].map(item => ({
      ...item,
      text: trimItkBullet(item.text),
    }))
  }

  // Step 2: deduplication — NeedToKnow and InTheKnow slugs take priority
  const usedSlugs = new Set<string>()
  for (const item of content.needToKnow) usedSlugs.add(item.slug)

  for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
    content.inTheKnow[cat] = content.inTheKnow[cat].filter(item => {
      if (!item.slug) return true
      if (usedSlugs.has(item.slug)) return false
      usedSlugs.add(item.slug)
      return true
    })
  }

  // Build a topic word set from NeedToKnow titles for topic-level deduplication
  const ntkTopicWords = new Set<string>()
  for (const ntk of content.needToKnow) {
    const story = cappedStories.find(s => s.slug === ntk.slug)
    if (story) for (const w of sigWords(story.title)) ntkTopicWords.add(w)
  }

  content.etcetera = (content.etcetera.filter(item => {
    const etc = typeof item === 'string' ? { text: item, slug: null } : item
    // Drop slugless Etcetera items — Claude uses these for meta-commentary rather than real facts
    if (!etc.slug) return false
    if (usedSlugs.has(etc.slug)) return false
    // Text-based serious-topic check — catches items whose generated text has serious keywords
    // even if the slug lookup didn't catch them in step 1
    const generatedText = etc.text.toLowerCase()
    if (ETCETERA_SERIOUS_KEYWORDS.some(k => generatedText.includes(k))) return false
    // Also drop analysis/commentary items that slipped past step 1 (e.g. null slug at that point)
    if (isCommentaryItem(etc.slug)) return false
    const slugStory = cappedStories.find(s => s.slug === etc.slug)
    if (slugStory?.category === 'analysis') return false
    // Drop Etcetera items whose topic overlaps significantly with a NeedToKnow story
    const story = slugStory
    if (story) {
      let overlap = 0
      for (const w of sigWords(story.title)) if (ntkTopicWords.has(w)) overlap++
      if (overlap >= 2) return false  // same topic already in NeedToKnow
    }
    usedSlugs.add(etc.slug)
    return true
  }) as EtceteraItem[]).map(item => ({
    ...item,
    // Truncate Claude-generated text to last complete sentence within 240 chars
    text: toEtceteraText(item.text, 240),
  }))

  // Step 3: pad Etcetera AFTER deduplication and promo filtering so the count is accurate
  const MIN_ETCETERA = 3
  const ETCETERA_MIN_VIEWS = 500  // don't pad with zero-traction stories

  if (content.etcetera.length < MIN_ETCETERA) {
    for (const s of cappedStories) {
      if (content.etcetera.length >= MIN_ETCETERA) break
      if (usedSlugs.has(s.slug) || !s.description) continue
      if ((s.view_count ?? 0) < ETCETERA_MIN_VIEWS) continue
      if (PROMO_TERMS.some(t => s.description.toLowerCase().includes(t))) continue
      // Don't pad with commentary, analysis, raw footage, or serious-topic stories
      if (analysisCommentarySlugs.has(s.slug)) continue
      if (getContentType(s) === 'commentary') continue
      if (getContentType(s) === 'footage') continue
      if (s.category === 'analysis') continue
      // Don't pad with low-credibility sources — Etcetera padding must still feel premium
      if ((s.source_tier ?? 99) > 8) continue
      // Only check the title for serious keywords in padding — description is too broad on heavy news days
      const titleLower = (s.title ?? '').toLowerCase()
      if (ETCETERA_SERIOUS_KEYWORDS.some(k => titleLower.includes(k))) continue
      content.etcetera.push({ text: toEtceteraText(s.description), slug: s.slug })
      usedSlugs.add(s.slug)
    }
  }

  // Collect all slugs used in globalBlindspots, globalLens, and howWorldSeesIt so we can repair hallucinated titles
  const titledSlugs = new Set<string>()
  for (const item of content.globalBlindspots ?? []) titledSlugs.add(item.slug)
  for (const item of content.globalLens ?? []) titledSlugs.add(item.slug)
  for (const ntk of content.needToKnow) {
    for (const w of ntk.howWorldSeesIt ?? []) titledSlugs.add(w.slug)
  }

  // Fetch actual titles from DB and overwrite whatever Claude produced
  if (titledSlugs.size > 0) {
    const { data: dbStories } = await supabase
      .from('stories')
      .select('slug, title, source, journalist_username')
      .in('slug', [...titledSlugs])

    const titleMap = new Map((dbStories ?? []).map((s: { slug: string; title: string }) => [s.slug, s.title]))

    // Build a slug→outlet-name map to repair geographic region labels (Claude ignores the prompt rule)
    // Strip "YouTube/" prefix, clean up handles
    const outletNameMap = new Map<string, string>()
    for (const s of dbStories ?? []) {
      const raw: string = s.source ?? s.journalist_username ?? ''
      const name = raw.replace(/^YouTube\//i, '').replace(/^@/, '').trim()
      if (name) outletNameMap.set(s.slug, name)
    }
    // Geographic labels Claude uses instead of outlet names
    const GEO_LABELS = new Set([
      'europe', 'middle east', 'asia', 'africa', 'australia', 'south asia',
      'latin america', 'south america', 'north america', 'central asia',
      'east asia', 'southeast asia', 'sub-saharan africa', 'north africa',
      'eastern europe', 'western europe', 'oceania', 'caribbean',
      'korea', 'japan', 'china', 'india', 'russia', 'israel', 'iran',
      'canada', 'mexico', 'brazil', 'ukraine', 'turkey', 'pakistan',
    ])

    // Fix globalBlindspots — drop entries where slug doesn't exist in DB or summary is empty
    // Also drop trend-synthesis items: these are forward-looking analysis pieces, not news events
    const TREND_SYNTHESIS_PHRASES = [
      'within the next decade', 'over the next decade', 'in the coming decade',
      'accelerate toward', 'accelerating toward', 'on track to',
      'could reshape', 'could transform', 'could redefine', 'could disrupt',
      'may reshape', 'may transform', 'may redefine',
      'expected to reach', 'projected to', 'set to become',
      'growing movement', 'a new era of', 'marks a turning point',
      'analysts say', 'experts warn', 'experts say',
    ]
    const isTrendSynthesis = (summary: string): boolean => {
      const lower = summary.toLowerCase()
      return TREND_SYNTHESIS_PHRASES.some(p => lower.includes(p))
    }
    const seenBlindspotOutlets = new Map<string, number>()  // outlet → count
    const BLINDSPOT_MAX_PER_OUTLET = 1
    content.globalBlindspots = (content.globalBlindspots ?? []).filter(item => {
      if (!titleMap.has(item.slug)) return false
      if (!item.summary?.trim()) return false
      if (usedSlugs.has(item.slug)) return false  // already in InTheKnow — don't double-list
      if (isTrendSynthesis(item.summary)) return false  // reject future-facing trend analysis
      // Drop analysis-labeled blindspot items — should be reported events only
      // Check globalStories (not cappedStories — blindspot items are international, not US)
      const dbStory = (globalStories ?? []).find((s: { slug: string }) => s.slug === item.slug)
        ?? cappedStories.find(s => s.slug === item.slug)
      if ((dbStory as { category?: string })?.category === 'analysis') return false
      item.title = titleMap.get(item.slug)!
      // Repair geographic region labels — replace with actual outlet name from DB
      if (GEO_LABELS.has(item.region.toLowerCase())) {
        const outletName = outletNameMap.get(item.slug)
        if (outletName) item.region = outletName
      }
      // Deduplicate by outlet — max 1 item per outlet in Blindspot
      const outlet = item.region.toLowerCase()
      const count = seenBlindspotOutlets.get(outlet) ?? 0
      if (count >= BLINDSPOT_MAX_PER_OUTLET) return false
      seenBlindspotOutlets.set(outlet, count + 1)
      return true
    })

    // Add Blindspot slugs to usedSlugs so Lens dedup catches cross-section duplicates
    for (const item of content.globalBlindspots ?? []) usedSlugs.add(item.slug)

    // Fix globalLens — drop unknowns, restore real titles, deduplicate by outlet, repair geo labels, cap at 4
    // Also drop items already used in InTheKnow or Blindspot (cross-dedup against usedSlugs)
    const seenLensOutlets = new Set<string>()
    content.globalLens = (content.globalLens ?? []).filter(item => {
      if (!titleMap.has(item.slug)) return false
      if (!item.summary?.trim()) return false
      if (usedSlugs.has(item.slug)) return false  // already in InTheKnow
      // Repair geographic region labels
      if (GEO_LABELS.has(item.region.toLowerCase())) {
        const outletName = outletNameMap.get(item.slug)
        if (outletName) item.region = outletName
      }
      if (seenLensOutlets.has(item.region)) return false  // one item per outlet
      seenLensOutlets.add(item.region)
      item.title = titleMap.get(item.slug)!
      // Repair the "ABC News Australia aBC Australia centers…" duplication artifact
      // using the canonical outlet name, so the stored summary (email + feed) is clean.
      item.summary = repairLensOutletEcho(item.summary, outletNameMap.get(item.slug) ?? item.region)
      return true
    }).slice(0, 4)

    // Populate howWorldSeesIt titles from DB, repair geographic region labels
    // to the actual outlet name (Task 6 — region stays outlet-home in the
    // story data, but the lead's World view shows the outlet, e.g. "Arirang
    // News" not "Korea"), then deduplicate by outlet.
    for (const ntk of content.needToKnow) {
      if (!ntk.howWorldSeesIt) continue
      const seenOutlets = new Set<string>()
      // Topical-overlap gate: the model sometimes attaches a foreign clip that only
      // thematically rhymes with the card (Dec 8 2026: a Greece/Israel exercise on a
      // US-jet-friendly-fire lead). Require the entry's real DB title to share >=2
      // significant words with the card; a stretch is dropped, and an entry with no
      // genuine foreign take shows nothing rather than a non-sequitur.
      const cardText = `${ntk.sectionTitle} ${(ntk.paragraphs ?? []).join(' ')}`
      ntk.howWorldSeesIt = ntk.howWorldSeesIt.filter(w => {
        const dbTitle = titleMap.get(w.slug)
        if (!dbTitle) return false
        if (!sharesTopic(cardText, dbTitle)) return false  // drop off-topic stretch
        if (GEO_LABELS.has(w.region.toLowerCase())) {
          const outletName = outletNameMap.get(w.slug)
          if (outletName) w.region = outletName
        }
        if (seenOutlets.has(w.region)) return false  // drop duplicate outlet
        seenOutlets.add(w.region)
        w.title = dbTitle
        return true
      })
      if (ntk.howWorldSeesIt.length === 0) delete ntk.howWorldSeesIt
    }
  }

  // Etcetera significance filter — promote or drop items that are too important for this shelf
  // Items about elections, government transitions, war outcomes, or major policy belong in InTheKnow
  const ETCETERA_TOO_SIGNIFICANT = [
    'election', 'elected', 'wins supermajority', 'ousts', 'parliament', 'prime minister', 'president',
    'orban', 'orbán', 'magyar', 'blockade', 'ceasefire', 'war', 'killed', 'nuclear',
    'nato', 'supreme court', 'indicted', 'convicted', 'sentenced',
  ]
  // Tier/coverage guard (Task 3): a Tier 1-2 source at Corroborated confidence
  // (or 5+ outlet coverage) is too substantive for the "lower-stakes" Also
  // Worth Knowing shelf — drop it here so it isn't mis-shelved. The prompt is
  // also instructed to route these to a substantive section instead.
  const etcBySlug = new Map(cappedStories.map(s => [s.slug, s]))
  function tooSubstantiveForEtcetera(slug: string | null | undefined): boolean {
    if (!slug) return false
    const s = etcBySlug.get(slug)
    if (!s) return false
    const tier = s.source_tier ?? 99
    const covered = s.msm_outlet_coverage?.covered?.length ?? 0
    const label = getConfidenceLabel(s as Parameters<typeof getConfidenceLabel>[0])
    return tier <= 2 && (label === 'CORROBORATED' || covered >= 5)
  }
  content.etcetera = content.etcetera.filter(item => {
    const t = item.text.toLowerCase()
    if (ETCETERA_TOO_SIGNIFICANT.some(k => t.includes(k))) return false
    if (typeof item !== 'string' && tooSubstantiveForEtcetera(item.slug)) return false
    return true
  })

  // Cap Etcetera at 3 (homepage gate hard rule — applied after padding so minimum is still met first)
  content.etcetera = content.etcetera.slice(0, 3)

  // Global Lens backfill — the model intermittently ships an empty Lens even when
  // international outlets clearly cover the day's US-adjacent stories (recurring
  // empty-Lens failure, e.g. the Nov-17 edition: 9 eligible regional stories, Lens
  // blank). Deterministically promote REAL overlapping international stories: each
  // must share a topic with something already on the US page, so it is a genuine
  // cross-origin lens, not foreign filler. Only commit if Lens reaches its display
  // floor of two — an honestly-empty Lens stays empty.
  {
    content.globalLens = content.globalLens ?? []
    if (content.globalLens.length < GLOBAL_LENS_TARGET) {
      // Slugs already placed anywhere on the page (NTK/InTheKnow/Etcetera/Blindspot
      // via usedSlugs) plus Lens itself and each lead's World-view section.
      const lensUsedSlugs = new Set<string>(usedSlugs)
      for (const b of content.globalBlindspots ?? []) lensUsedSlugs.add(b.slug)
      for (const l of content.globalLens) lensUsedSlugs.add(l.slug)
      for (const ntk of content.needToKnow) for (const w of ntk.howWorldSeesIt ?? []) lensUsedSlugs.add(w.slug)

      // Word set of what the reader is already seeing on the US page, so a Lens
      // pick must demonstrably overlap it (>= 2 significant shared words).
      const pageWords = new Set<string>()
      for (const ntk of content.needToKnow) for (const w of sigWords(ntk.sectionTitle)) pageWords.add(w)
      for (const items of Object.values(content.inTheKnow)) for (const i of items) for (const w of sigWords(i.text)) pageWords.add(w)
      const overlapsUsPage = (title: string): boolean => {
        let overlap = 0
        for (const w of sigWords(title)) if (pageWords.has(w)) { if (++overlap >= 2) return true }
        return false
      }

      const firstSentence = (text: string): string => {
        const clean = text.replace(/\s+/g, ' ').trim()
        const stop = clean.search(/[.!?](?:\s|$)/)
        const s = stop >= 0 ? clean.slice(0, stop + 1) : clean
        return s.length > 180 ? s.slice(0, 177).trimEnd() + '…' : s
      }
      const toOutlet = (raw: string | null | undefined): string =>
        (raw ?? '').replace(/^YouTube\//i, '').replace(/^@/, '').trim()

      const lensCandidates: LensCandidate[] = [...(worldViewStories ?? []), ...(globalStories ?? [])]
        .map(s => ({
          slug: s.slug,
          title: s.title,
          outlet: toOutlet(s.source ?? s.journalist_username),
          summary: firstSentence(s.description ?? ''),
          sourceTier: s.source_tier ?? 99,
        }))

      const additions = selectGlobalLensBackfill(content.globalLens, lensUsedSlugs, lensCandidates, overlapsUsPage)
      // Only commit if the section reaches the display floor of two; otherwise
      // leave Lens as the model returned it (a legitimately-empty section).
      if (additions.length > 0 && content.globalLens.length + additions.length >= 2) {
        content.globalLens.push(...additions)
        console.warn(`[digest] Global Lens backfill: added ${additions.length} overlapping international ${additions.length === 1 ? 'story' : 'stories'} (${additions.map(a => `${a.region}: ${a.title}`).join('; ')}) — model left Lens at ${content.globalLens.length - additions.length}`)
      }
    }
  }

  // Cap Global Lens at 4 (homepage gate)
  if (content.globalLens) content.globalLens = content.globalLens.slice(0, 4)

  // Build mainstream pulse — prefer DB stories (with slugs), fall back to RSS per outlet
  const dbPulseByHandle = new Map<string, { slug: string; title: string }>()
  for (const s of (mainstreampulseStoriesRaw ?? [])) {
    const h = (s.journalist_username ?? '').toLowerCase()
    if (!dbPulseByHandle.has(h)) dbPulseByHandle.set(h, { slug: s.slug, title: s.title })
  }
  const rssByLabel = new Map(rssMainstreamPulse.map(i => [i.source, i]))
  const mergedPulse: MainstreamPulseItem[] = Object.entries(MAINSTREAM_PULSE_OUTLETS).flatMap<MainstreamPulseItem>(([handle, { label, descriptor }]) => {
    const db = dbPulseByHandle.get(handle)
    // When we host the outlet's clip, link to the on-site /story page: it embeds
    // the clip AND carries our trust labels, keeping the reader on TopNewsClips
    // (the point of the Pulse section). Tagged internal_context so the link
    // integrity check treats it as a deliberate internal link, not a defect.
    if (db) return [{ headline: db.title, source: label, descriptor, slug: db.slug, linkMode: 'internal_context' }]
    // Outlets with no hosted clip fall back to the external RSS source link.
    const rss = rssByLabel.get(label)
    if (rss) return [{ headline: rss.headline, source: rss.source, descriptor: rss.descriptor, url: rss.url, linkMode: 'external_source' }]
    return []
  })

  if (mergedPulse.length > 0) content.mainstreamPulse = mergedPulse

  // Blocking QC: drop any over-length World view section before saving
  const droppedWorldViews = enforceWorldViewCap(content)
  if (droppedWorldViews.length > 0) {
    console.warn(`[digest] dropped over-length World view sections: ${droppedWorldViews.join(', ')}`)
  }

  // Freshness for the lighter sections (Etcetera + In The Know), on a looser
  // 7-day window than Need To Know's 72h. Catches month-old dated leaks like
  // "McConnell hospitalized June 14" in a mid-July edition. Global Blindspot/
  // Lens and mainstreamPulse are intentionally exempt (late international
  // coverage and MSM-headline links are legitimately older).
  {
    const editionNow = new Date()
    const staleReason = (text: string) => needToKnowFreshness(text, editionNow, SECONDARY_SECTION_MAX_AGE_HOURS)
    content.etcetera = content.etcetera.filter(it => {
      const r = staleReason(it.text)
      if (!r.fresh) console.warn(`[digest] etcetera freshness: dropping "${it.text.slice(0, 70)}" — ${r.reason}`)
      return r.fresh
    })
    for (const cat of Object.keys(content.inTheKnow) as Array<keyof typeof content.inTheKnow>) {
      content.inTheKnow[cat] = content.inTheKnow[cat].filter(it => {
        const r = staleReason(it.text)
        if (!r.fresh) console.warn(`[digest] inTheKnow freshness: dropping "${cat}" item "${it.text.slice(0, 70)}" — ${r.reason}`)
        return r.fresh
      })
    }
  }

  // Comedy backstop: guarantee a comedy link. If Comedy & Satire is empty after
  // all filtering, promote the freshest unused, non-evergreen comedy story from
  // the pool. The needToKnowFreshness check excludes evergreen reels (via
  // EVERGREEN_PATTERN) and stale clips, so the backstop only pulls topical satire.
  if ((content.inTheKnow['Comedy & Satire']?.length ?? 0) === 0) {
    const editionNow = new Date()
    const usedSlugs = new Set<string>()
    content.needToKnow.forEach(i => usedSlugs.add(i.slug))
    for (const items of Object.values(content.inTheKnow)) items.forEach(i => { if (i.slug) usedSlugs.add(i.slug) })
    content.etcetera.forEach(i => { if (i.slug) usedSlugs.add(i.slug) })
    const pick = pickComedyBackstop(
      cappedStories.map(s => ({ slug: s.slug, category: s.category, created_at: s.created_at, text: `${s.title} ${s.description ?? ''}` })),
      usedSlugs,
      text => needToKnowFreshness(text, editionNow, SECONDARY_SECTION_MAX_AGE_HOURS).fresh,
    )
    if (pick) {
      const story = cappedStories.find(s => s.slug === pick.slug)
      const summary = firstSentence(story?.description ?? '').split(/\s+/).slice(0, 45).join(' ')
      content.inTheKnow['Comedy & Satire'].push({ text: summary, slug: pick.slug })
      console.warn(`[digest] comedy backstop: promoted "${story?.title}" — Comedy & Satire was empty`)
    }
  }

  // Blocking QC: drop any over-length Global Blindspot entry (Task 5)
  const droppedBlindspots = enforceBlindspotCap(content)
  if (droppedBlindspots.length > 0) {
    console.warn(`[digest] dropped over-length Global Blindspot entries: ${droppedBlindspots.join(', ')}`)
  }

  // Defensive net: if every NTK filter left Need To Know empty, don't silently
  // withhold the edition when a domestic hard-news story is strongly MSM-
  // corroborated — promote the strongest one. The root fix is the confidence
  // label (confidence.ts); this catches the residual case where the model still
  // omits a demonstrably-real story (e.g. Sen. Graham's death, carried only by a
  // lone Tier-8 clip). Reuses the same eligibility + coverage signals as
  // candidate selection, so a promoted slug is always in validNtkSlugs.
  //
  // Fires whenever NTK is BELOW the 3-item floor (not only when empty): the model
  // often returns 1-2 items while lead-eligible domestic stories sit in the pool,
  // routed to In The Know. Top up from the best-corroborated eligible candidates,
  // skipping topic-duplicates of what is already in NTK, and move each promoted
  // story OUT of In The Know / Etcetera so it is never shown twice.
  if (content.needToKnow.length < NEED_TO_KNOW_TARGET) {
    const sameNtkTopic = (a: string, b: string): boolean => {
      const wb = sigWords(b)
      let overlap = 0
      for (const w of sigWords(a)) if (wb.has(w)) overlap++
      return overlap >= 2
    }
    const backfillEditionNow = new Date()
    const additions = selectNeedToKnowBackfill(
      content.needToKnow.map(i => ({ slug: i.slug, title: i.sectionTitle })),
      freshCandidates
        // Don't re-promote a story the 72h freshness gate just dropped. freshCandidates
        // is "fresh" only by ingest time (created_at), so a recap uploaded this week
        // about a week-old event (e.g. an Oct-16 shooting leading the Oct-22 edition)
        // is still in the pool — apply the same event-freshness gate here.
        .filter(s => needToKnowFreshness(`${s.title} ${s.description ?? ''}`, backfillEditionNow).fresh)
        .map(s => ({
          slug: s.slug,
          title: s.title,
          description: s.description,
          coveredCount: coverageCount(s),
          eligible: isNeedToKnowEligible(s, 80),
        })),
      sameNtkTopic,
    )
    if (additions.length > 0) {
      const startCount = content.needToKnow.length
      const promotedSlugs = new Set(additions.map(a => a.slug))
      for (const add of additions) {
        const story = cappedStories.find(s => s.slug === add.slug)
        content.needToKnow.push({
          sectionTitle: fallbackSectionTitle(add.title),
          slug: add.slug,
          paragraphs: [story?.description ?? add.description ?? ''],
        })
      }
      // Move promoted stories out of lower sections so they are not duplicated.
      for (const cat of Object.keys(content.inTheKnow) as (keyof typeof content.inTheKnow)[]) {
        content.inTheKnow[cat] = content.inTheKnow[cat].filter(i => !i.slug || !promotedSlugs.has(i.slug))
      }
      content.etcetera = (content.etcetera ?? []).filter(i => !i.slug || !promotedSlugs.has(i.slug))
      console.warn(`[digest] NTK backfill: promoted ${additions.length} corroborated domestic ${additions.length === 1 ? 'story' : 'stories'} (${additions.map(a => `${a.title} [${a.coveredCount}]`).join(', ')}) — model left Need To Know at ${startCount} of ${NEED_TO_KNOW_TARGET}`)
    }
  }

  // Lead eligibility gate (production wiring). The model orders Need To Know and
  // needToKnow[0] becomes the lead; nothing above verified the lead is reported,
  // corroborated, and consequential. Apply the gate: promote the strongest
  // eligible Need To Know item when the chosen lead fails, else keep it and
  // attach a degraded notice so a weak lead is never shipped silently.
  {
    const leadStoryBySlug = new Map(cappedStories.map(s => [s.slug, s]))
    const asLeadCandidate = (slug: string): LeadCandidate | undefined => {
      const s = leadStoryBySlug.get(slug)
      return s ? (s as unknown as LeadCandidate) : undefined
    }
    const leadEnforcement = enforceLeadEligibility(content.needToKnow, asLeadCandidate, {
      policyForSlug: slug => {
        const s = leadStoryBySlug.get(slug)
        return s ? policyForStory(s, sourcePolicies) : undefined
      },
    })
    content.needToKnow = leadEnforcement.needToKnow
    if (leadEnforcement.reorderedTo) {
      console.warn(`[digest] lead reordered to "${leadEnforcement.reorderedTo}" — original lead failed the eligibility gate`)
    }
    if (leadEnforcement.notice) {
      content.leadNotice = leadEnforcement.notice
      console.warn(`[digest] degraded lead: ${leadEnforcement.notice.message} Failed gate(s): ${leadEnforcement.notice.failedGates.join(' ')}`)
    }
  }

  // Warm orientation open (greeting + throughline + "also inside"), crafted in the
  // 1440 voice. Runs on the FINAL content so the preview reflects what shipped;
  // buildDigestIntroLLM validates every field and falls back to the deterministic
  // builder, so a bad/absent completion never blocks the edition.
  const introGenerate = async (prompt: string): Promise<string> => {
    const msg = await createWithRetry({
      model: 'claude-sonnet-4-6',
      max_tokens: 600,
      messages: [{ role: 'user', content: prompt }],
    })
    const block = msg.content.find(b => b.type === 'text')
    return block && block.type === 'text' ? block.text : ''
  }
  content.intro = (await buildDigestIntroLLM(content, today, introGenerate)) ?? undefined

  // Validate digest quality before saving
  const digestIssues = validateDigest(content, validNtkSlugs)
  if (digestIssues.length > 0) {
    console.warn('[digest] validation warnings:', digestIssues)
  } else {
    console.log('[digest] validation passed')
  }

  // Upsert by date — regenerating today's digest overwrites the previous one
  const { data: digest, error: insertError } = await supabase
    .from('digests')
    .upsert({ date: today, content, generated_at: new Date().toISOString() }, { onConflict: 'date' })
    .select()
    .single()

  if (insertError) throw new Error(`Failed to store digest: ${insertError.message}`)

  return digest as Digest
}

export async function getLatestDigest(): Promise<Digest | null> {
  if (!hasServiceKey()) return null
  const supabase = getSupabase()
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
  const { data } = await supabase
    .from('digests')
    .select('*')
    .lte('date', today)
    .order('date', { ascending: false })
    .limit(1)
    .single()
  return (data as Digest) ?? null
}

export interface DigestSummary {
  id: string
  date: string
  generated_at: string
}

export async function getRecentDigests(n: number): Promise<DigestSummary[]> {
  if (!hasServiceKey()) return []
  const supabase = getSupabase()
  const { data } = await supabase
    .from('digests')
    .select('id, date, generated_at')
    .order('date', { ascending: false })
    .limit(n)
  return (data ?? []) as DigestSummary[]
}

export async function getDigestByDate(date: string): Promise<Digest | null> {
  if (!hasServiceKey()) return null
  const supabase = getSupabase()
  const { data } = await supabase
    .from('digests')
    .select('*')
    .eq('date', date)
    .single()
  return (data as Digest) ?? null
}
