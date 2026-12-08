// Topical-overlap gate for a Need To Know card's "How the World Sees It" entries.
// The entries are LLM-produced, and the model sometimes attaches a foreign clip
// that only thematically rhymes with the card instead of covering the same event
// (Dec 8 2026: a Greece/Israel exercise stuck onto a US-jet-friendly-fire lead).
// This keeps only entries that share real subject words with the card, so a
// stretch is dropped and the card shows nothing rather than a non-sequitur.

// Mirrors lib/digest.ts sigWords: drop stopwords and tokens of 3 chars or fewer,
// leaving the distinctive subject words (places, people, nouns) to compare on.
const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'that', 'this', 'is', 'are', 'was', 'were', 'be', 'been', 'have',
  'has', 'had', 'will', 'after', 'during', 'its', 'as', 'over', 'into',
])

function significantWords(text: string): Set<string> {
  return new Set(
    text.toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 3 && !STOP.has(w)),
  )
}

// True when `worldText` shares at least `minOverlap` significant words with
// `cardText` — a genuine same-subject match, not a vague conceptual parallel.
export function sharesTopic(cardText: string, worldText: string, minOverlap = 2): boolean {
  const cardWords = significantWords(cardText)
  if (cardWords.size === 0) return false
  let overlap = 0
  for (const w of significantWords(worldText)) {
    if (cardWords.has(w) && ++overlap >= minOverlap) return true
  }
  return false
}
