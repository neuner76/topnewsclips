import { describe, expect, it } from 'vitest'
import { sharesTopic } from './digest-world-view'

// "How the World Sees It" is LLM-produced and the model sometimes attaches a
// foreign clip that only loosely rhymes with the card. Dec 8 2026: the lead card
// about a US Navy jet downed by friendly fire near the Strait of Hormuz carried a
// world-view about "Israeli special forces rejoin a military exercise in Greece"
// — a thematic stretch, not foreign coverage of the crash. This gate keeps only
// entries that share real subject words with the card (>=2 significant words),
// so a stretch is dropped and the card shows nothing rather than a non-sequitur.
describe('sharesTopic', () => {
  const hormuzCard =
    'US Jet Down Near Hormuz. A U.S. fighter jet went down near the Strait of Hormuz on Friday in ' +
    'what the U.S. military characterized as a friendly fire incident involving another American aircraft.'

  it('drops the Dec-8 mismatch (Greece/Israel exercise vs the Hormuz jet crash)', () => {
    expect(sharesTopic(hormuzCard, 'Israeli special forces rejoin international military exercise in Greece')).toBe(false)
  })

  it('keeps a genuine foreign take on the same event (shared subject nouns)', () => {
    expect(sharesTopic(hormuzCard, 'Iran condemns American aircraft loss near the Strait of Hormuz')).toBe(true)
  })

  it('requires at least two shared significant words — one is not enough', () => {
    // only "military" overlaps → not a match
    expect(sharesTopic(hormuzCard, 'German military budget debate resumes in Bundestag')).toBe(false)
  })

  it('ignores short/stopword tokens so overlap reflects real subject words', () => {
    // "the", "of", "a", "in", "on" overlap but are not significant → no match
    expect(sharesTopic('The vote on the bill in the house', 'A note on the plan for the week')).toBe(false)
  })

  it('honors a custom minimum overlap', () => {
    const a = 'Ukraine drone strike on Russian refinery'
    const b = 'Russian refinery fire after Ukraine drone strike'
    expect(sharesTopic(a, b, 3)).toBe(true)
    expect(sharesTopic('Ukraine policy shift', 'Russian refinery output', 2)).toBe(false)
  })

  it('returns false for empty or wordless input', () => {
    expect(sharesTopic('', 'Iran condemns American aircraft loss near Hormuz')).toBe(false)
    expect(sharesTopic(hormuzCard, '')).toBe(false)
  })
})
