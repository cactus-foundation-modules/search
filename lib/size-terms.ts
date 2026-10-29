// Sizes, made comparable. Shops write a width one way ("160cm", "W1600 x
// D800mm", "1.6m") and shoppers type it another ("1600", "1600mm", "160 cm"),
// and to Postgres' parser those are unrelated words - so a shopper asking for a
// 1600 bench desk found nothing on a listing that offers one at 160cm.
//
// Both sides are brought to one canonical word per size, whole millimetres
// ("size1600mm"): the indexer writes it beside every measurement it reads (see
// annotateSizes), and the query side swaps a size the shopper typed for "this
// literal OR that canonical word" (see parseQuerySizes). Pure functions, no
// database - lib/tsquery.ts turns the result into SQL.

export type QuerySize = {
  // What the shopper typed, still matched as typed so nothing that matched
  // before stops matching while the index catches up.
  literal: string
  mm: number
}

const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`
// Longest first, so "millimetres" is never read as "m" followed by junk.
const UNIT = String.raw`millimet(?:re|er)s?|centimet(?:re|er)s?|met(?:re|er)s?|mm|cm|m`
// An optional dimension letter, as in "W1600 x D800mm".
const AXIS = String.raw`(?:[whdl]\s?)?`

// A measurement in running text: one number, or a chain of up to three joined
// by "x" (or a range joined by a dash, "1200-1600mm"), then a unit that applies
// to every number in the chain. Not preceded
// by a word character, so product codes like "OSL0160" stay codes; not followed
// by one either, so "2 min", "3 metal legs" and "20 m2" are not lengths.
const MEASUREMENT = new RegExp(
  String.raw`(?<![\w.])(${AXIS}(?:${NUM})(?:\s?[x×\-–]\s?${AXIS}(?:${NUM})){0,2})\s?(${UNIT})(?![\w²³])`,
  'gi',
)

const NUM_ONLY = new RegExp(String.raw`^(?:${NUM})$`)
const NUM_WITH_UNIT = new RegExp(String.raw`^(${NUM})(${UNIT})$`, 'i')
const UNIT_ONLY = new RegExp(String.raw`^(?:${UNIT})$`, 'i')

export function sizeToken(mm: number): string {
  return `size${mm}mm`
}

function unitFactor(unit: string): number {
  const u = unit.toLowerCase()
  if (u === 'mm' || u.startsWith('millimet')) return 1
  if (u === 'cm' || u.startsWith('centimet')) return 10
  return 1000
}

// Whole millimetres or nothing: a fractional millimetre is not a size anyone
// shops by, and a canonical word has to be an exact match to be any use.
function toMillimetres(value: string, unit: string): number | null {
  const n = Number(value.replace(/,/g, '')) * unitFactor(unit)
  const mm = Math.round(n * 1000) / 1000
  if (!Number.isInteger(mm) || mm < 1 || mm > 100_000) return null
  return mm
}

/** Text with a canonical size word after every measurement in it, for the
 *  search vector only - the stored body and the snippets cut from it never
 *  show these words. Inserted in place rather than appended so a size stays
 *  near the words around it, which is what cover-density ranking rewards. */
export function annotateSizes(text: string): string {
  return text.replace(MEASUREMENT, (match: string, chain: string, unit: string) => {
    const tokens = new Set<string>()
    for (const value of chain.match(new RegExp(NUM, 'g')) ?? []) {
      const mm = toMillimetres(value, unit)
      if (mm !== null) tokens.add(sizeToken(mm))
    }
    return tokens.size ? `${match} ${[...tokens].join(' ')}` : match
  })
}

// A unit-less number reads as a size only where furniture sizes live: 30 to
// 299 as centimetres (a "140 bench desk" is 1400mm), 300 to 6000 as
// millimetres (a "1600 desk"). Anything else - "2 person", "10 year", "8000" -
// is left as an ordinary word.
function bareMillimetres(token: string): number | null {
  if (!/^\d+$/.test(token)) return null
  const n = Number(token)
  if (n >= 30 && n < 300) return n * 10
  if (n >= 300 && n <= 6000) return n
  return null
}

/** Splits the sizes out of a search, leaving the rest of its words in order.
 *  Leaves websearch syntax alone for the same reason splitPrefix does - a
 *  quoted phrase, a `-negation` or an `or` is precise by intent, and pulling a
 *  word out of the middle of one changes what it means. */
export function parseQuerySizes(q: string): { text: string; sizes: QuerySize[] } {
  const trimmed = q.trim()
  if (/"/.test(trimmed) || /(^|\s)-\S/.test(trimmed) || /(^|\s)or(\s|$)/i.test(trimmed)) {
    return { text: trimmed, sizes: [] }
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  const rest: string[] = []
  const sizes: QuerySize[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? ''
    // "(1600)" and "1600," are still sizes; the brackets and commas are not.
    const word = token.replace(/^[([]+|[)\],;:!?]+$/g, '')
    const next = tokens[i + 1]?.replace(/[)\],;:!?.]+$/g, '')
    const joined = NUM_WITH_UNIT.exec(word)
    const joinedMm = joined ? toMillimetres(joined[1] ?? '', joined[2] ?? '') : null
    if (joinedMm !== null) {
      sizes.push({ literal: word, mm: joinedMm })
      continue
    }
    const pairedMm = NUM_ONLY.test(word) && next !== undefined && UNIT_ONLY.test(next) ? toMillimetres(word, next) : null
    if (pairedMm !== null) {
      sizes.push({ literal: `${word} ${next}`, mm: pairedMm })
      i += 1
      continue
    }
    const bareMm = bareMillimetres(word)
    if (bareMm !== null) {
      sizes.push({ literal: word, mm: bareMm })
      continue
    }
    rest.push(token)
  }
  return { text: rest.join(' '), sizes }
}
