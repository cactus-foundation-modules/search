import { describe, it, expect } from 'vitest'
import { splitPrefix, looseTerms, codePieces } from './query-terms'

describe('splitPrefix', () => {
  it('holds every leading term back as required text', () => {
    // The regression: the trailing word used to be ORed over the whole query,
    // so a full product name matched anything containing its last word and the
    // named product sank hundreds of rows down.
    expect(splitPrefix('Oslo Air Height Adjustable Office Desk')).toEqual({
      head: 'Oslo Air Height Adjustable Office',
      prefix: 'Desk',
    })
  })

  it('gives a single word no head', () => {
    expect(splitPrefix('desk')).toEqual({ head: '', prefix: 'desk' })
  })

  it('ignores surrounding whitespace', () => {
    expect(splitPrefix('  oslo   desk  ')).toEqual({ head: 'oslo', prefix: 'desk' })
  })

  it('leaves a one-character trailing token alone', () => {
    expect(splitPrefix('oslo d')).toEqual({ head: 'oslo d', prefix: null })
  })

  it('leaves a non-alphanumeric trailing token alone', () => {
    expect(splitPrefix('oslo desk!')).toEqual({ head: 'oslo desk!', prefix: null })
  })

  it.each([
    ['a quoted phrase', '"office desk"'],
    ['a negated term', 'desk -oslo'],
    ['the or operator', 'desk or chair'],
    ['the OR operator in caps', 'desk OR chair'],
  ])('does not touch %s', (_label, q) => {
    expect(splitPrefix(q)).toEqual({ head: q, prefix: null })
  })
})

describe('looseTerms', () => {
  it('ors every term as a prefix', () => {
    expect(looseTerms('Oslo Air Desk')).toBe('Oslo:* | Air:* | Desk:*')
  })

  it('strips characters to_tsquery would choke on', () => {
    expect(looseTerms('oslo & desk!')).toBe('oslo:* | desk:*')
  })

  it('counts terms matched elsewhere towards the two it needs', () => {
    // "1600 desk": the size is ORed in separately, so "desk" alone still relaxes.
    expect(looseTerms('desk', 1)).toBe('desk:*')
    expect(looseTerms('desk')).toBeNull()
  })

  it('returns null when every term is matched elsewhere', () => {
    expect(looseTerms('', 2)).toBeNull()
  })

  it('returns null for a single term - there is nothing to relax', () => {
    expect(looseTerms('desk')).toBeNull()
    expect(looseTerms('  desk  ')).toBeNull()
  })

  it('splits a code at its punctuation rather than squashing it', () => {
    // "PED22" matches none of what the parser indexes for "PED-22".
    expect(looseTerms('PED-22 zebra')).toBe('PED:* | 22:* | zebra:*')
  })

  it('still counts a punctuated code as one term', () => {
    expect(looseTerms('PED-22')).toBeNull()
  })
})

describe('codePieces', () => {
  it('nets every piece of a search of more than one term', () => {
    expect(codePieces('DS-CLR-1 Walnut')).toBe('ds:* | clr:* | 1:* | walnut:*')
  })

  it('is null for a single term, which only ever matches one vector whole', () => {
    expect(codePieces('DS-CLR-1')).toBeNull()
    expect(codePieces('  walnut ')).toBeNull()
  })

  it('never hands to_tsquery anything but alphanumerics', () => {
    expect(codePieces("a&b | c:* d!")).toBe('a:* | b:* | c:* | d:*')
  })
})
