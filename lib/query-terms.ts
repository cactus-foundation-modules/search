// Pure query-text handling, kept out of lib/query.ts so it can be tested
// without a database client. Everything here decides what text reaches
// Postgres' tsquery parsers - nothing here touches SQL.

// Splits the trailing word off so it can be prefix-matched ("gre" matches
// "green" while typing) while every earlier term stays required. Bails on the
// websearch syntax the split would corrupt - quoted phrases, `-negation` and
// the `or` operator - because those queries are precise by intent anyway.
export function splitPrefix(q: string): { head: string; prefix: string | null } {
  if (/"/.test(q) || /(^|\s)-\S/.test(q) || /(^|\s)or(\s|$)/i.test(q)) {
    return { head: q, prefix: null }
  }
  const parts = q.trim().split(/\s+/).filter(Boolean)
  const last = parts[parts.length - 1] ?? ''
  // to_tsquery throws on syntax errors, so only a purely alphanumeric token is
  // ever passed to it.
  if (!/^[A-Za-z0-9]{2,}$/.test(last)) return { head: q, prefix: null }
  return { head: parts.slice(0, -1).join(' '), prefix: last }
}

// Relaxed retry for a query that matched nothing: ANY term rather than all of
// them, so one stray or misspelt word does not empty the page. Pointless with a
// single term - there is nothing left to drop. Returns the to_tsquery argument,
// stripped to alphanumerics so the parser cannot be fed a syntax error.
// `otherTerms` counts terms the caller ORs in alongside (sizes, which are
// matched separately), so "1600 desk" is two terms even though one is not here.
// A term with punctuation in it is split at the punctuation rather than
// squashed: the parser indexes "PED-22" as "ped-22", "ped" and "22", so the
// pieces match where "PED22" would match nothing.
export function looseTerms(q: string, otherTerms = 0): string | null {
  const terms = q
    .split(/\s+/)
    .map((t) => t.split(/[^a-zA-Z0-9]+/).filter((piece) => piece.length >= 2))
    .filter((pieces) => pieces.length > 0)
  if (terms.length === 0 || terms.length + otherTerms < 2) return null
  return terms.flat().map((t) => `${t}:*`).join(' | ')
}

// Every alphanumeric run in a search of more than one term, each prefix-matched
// and ORed - the cheap, index-friendly net lib/query.ts casts over the product
// code vectors before checking a search whose words are split between a
// product's text and its codes ("DS-CLR-1 walnut"). Codes break up as the
// parser breaks them ("ds-clr-1" also indexes "ds", "clr", "1"), so every code
// a search names leaves at least one of these pieces in the code vector. Null
// for a single term, which can only ever match one vector whole.
export function codePieces(q: string): string | null {
  if (q.trim().split(/\s+/).filter(Boolean).length < 2) return null
  const pieces = q.split(/[^A-Za-z0-9]+/).filter(Boolean)
  if (pieces.length === 0) return null
  return [...new Set(pieces.map((t) => t.toLowerCase()))].map((t) => `${t}:*`).join(' | ')
}
