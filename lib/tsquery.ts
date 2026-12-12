import { Prisma } from '@prisma/client'
import { splitPrefix, looseTerms, codePieces } from './query-terms'
import { parseQuerySizes, sizeToken, type QuerySize } from './size-terms'

// The tsquery expressions lib/query.ts matches and ranks with, built from a
// search split into its sizes and its other words. Every string reaching a
// parser here is either a websearch/plainto input (which never throw) or
// stripped to alphanumerics first (to_tsquery, which does).

export type ParsedQuery = { text: string; sizes: QuerySize[] }

export function parseQuery(q: string): ParsedQuery {
  return parseQuerySizes(q)
}

// The prefix term is ANDed onto the rest, never ORed. ORing it made the last
// word of every query stand alone: searching a full product name matched every
// document containing "desk", 200-odd of them, and ts_rank_cd then floated the
// bodies that repeat the word above the product actually named in the query.
function wordsQuery(language: string, text: string): Prisma.Sql | null {
  if (!text.trim()) return null
  const { head, prefix } = splitPrefix(text)
  if (!prefix) return Prisma.sql`websearch_to_tsquery(${language}::regconfig, ${text})`
  // A one-word query has no head; websearch_to_tsquery('') only emits a notice.
  if (!head) return Prisma.sql`to_tsquery(${language}::regconfig, ${prefix + ':*'})`
  return Prisma.sql`(websearch_to_tsquery(${language}::regconfig, ${head}) && to_tsquery(${language}::regconfig, ${prefix + ':*'}))`
}

// A size matches as typed OR as its canonical word. The literal half keeps
// "1600" finding the article that says "1600" and covers documents indexed
// before sizes were; the canonical half finds the listing that says "160cm".
function sizeQuery(language: string, size: QuerySize): Prisma.Sql {
  return Prisma.sql`(plainto_tsquery(${language}::regconfig, ${size.literal}) || to_tsquery(${language}::regconfig, ${sizeToken(size.mm)}))`
}

/** Every word and every size required. Never empty for a non-empty search:
 *  whatever parseQuery did not take as a size is still in `text`. */
export function strictTsQuery(language: string, parsed: ParsedQuery): Prisma.Sql {
  const parts = [wordsQuery(language, parsed.text), ...parsed.sizes.map((s) => sizeQuery(language, s))]
    .filter((p): p is Prisma.Sql => p !== null)
  if (parts.length === 0) return Prisma.sql`to_tsquery(${language}::regconfig, '')`
  return Prisma.sql`(${Prisma.join(parts, ' && ')})`
}

/** Any word or any size, or null when there is only one term and so nothing to
 *  relax. */
export function looseTsQuery(language: string, parsed: ParsedQuery): Prisma.Sql | null {
  const words = looseTerms(parsed.text, parsed.sizes.length)
  if (!words && parsed.sizes.length < 2) return null
  const parts = [
    ...(words ? [Prisma.sql`to_tsquery(${language}::regconfig, ${words})`] : []),
    ...parsed.sizes.map((s) => sizeQuery(language, s)),
  ]
  return Prisma.sql`(${Prisma.join(parts, ' || ')})`
}

/** One tsquery per term - each word (prefix-matched, as the last word of the
 *  strict query is) and each size - for scoring how much of a search a title
 *  covers. A stopword comes back as an empty tsquery; callers skip those. */
export function termTsQueries(language: string, parsed: ParsedQuery): Prisma.Sql[] {
  const words = parsed.text
    .split(/\s+/)
    .map((t) => t.replace(/[^a-zA-Z0-9]/g, ''))
    .filter((t) => t.length >= 2)
  return [
    ...words.map((w) => Prisma.sql`to_tsquery(${language}::regconfig, ${w + ':*'})`),
    ...parsed.sizes.map((s) => sizeQuery(language, s)),
  ]
}

/** Any piece of the search, for netting documents whose words are split
 *  between their text and their codes. Null for a single-term search. */
export function codePiecesTsQuery(language: string, q: string): Prisma.Sql | null {
  const pieces = codePieces(q)
  return pieces ? Prisma.sql`to_tsquery(${language}::regconfig, ${pieces})` : null
}
