import { describe, it, expect } from 'vitest'
import { annotateSizes, parseQuerySizes, sizeToken } from './size-terms'

function tokensIn(text: string): string[] {
  return annotateSizes(text).match(/\bsize\d+mm\b/g) ?? []
}

describe('annotateSizes', () => {
  it.each([
    ['160cm', 'size1600mm'],
    ['160 cm', 'size1600mm'],
    ['1600mm', 'size1600mm'],
    ['1,600mm', 'size1600mm'],
    ['1.6m', 'size1600mm'],
    ['1.6 metres', 'size1600mm'],
    ['160 centimetres', 'size1600mm'],
    ['120CM', 'size1200mm'],
    ['80cm', 'size800mm'],
  ])('reads %s as %s', (text, token) => {
    expect(tokensIn(text)).toEqual([token])
  })

  it('reads every size in a list of widths', () => {
    // The Oslo bench copy that started this: "160cm" and nothing else.
    expect(tokensIn('desk widths of 120cm, 140cm or 160cm')).toEqual(['size1200mm', 'size1400mm', 'size1600mm'])
  })

  it('applies one unit to a whole dimension chain', () => {
    expect(tokensIn('160x80cm')).toEqual(['size1600mm', 'size800mm'])
    expect(tokensIn('W1600 x D800 x H730mm')).toEqual(['size1600mm', 'size800mm', 'size730mm'])
  })

  it('applies one unit to both ends of a range', () => {
    expect(tokensIn('Linking Bar for 1200-1600mm Desks')).toEqual(['size1200mm', 'size1600mm'])
  })

  it('puts the size word straight after the measurement, leaving the text intact', () => {
    expect(annotateSizes('a 160cm white desk')).toBe('a 160cm size1600mm white desk')
  })

  it.each([
    ['a product code', 'OSL0160cm'],
    ['minutes', '2 min'],
    ['a word starting with m', '3 metal legs'],
    ['square metres', '20 m2'],
    ['a bare number', 'seats 1600 people'],
    ['a fraction of a millimetre', '0.25mm'],
  ])('leaves %s alone', (_label, text) => {
    expect(annotateSizes(text)).toBe(text)
  })
})

describe('parseQuerySizes', () => {
  it.each([
    ['1600', 1600],
    ['1600mm', 1600],
    ['160cm', 1600],
    ['1.6m', 1600],
    ['160', 1600],
    ['140', 1400],
    ['1800', 1800],
    ['800', 800],
    ['80cm', 800],
  ])('takes %s as %smm', (q, mm) => {
    expect(parseQuerySizes(q)).toEqual({ text: '', sizes: [{ literal: q, mm }] })
  })

  it('takes a number and a separate unit as one size', () => {
    expect(parseQuerySizes('160 cm white desk')).toEqual({
      text: 'white desk',
      sizes: [{ literal: '160 cm', mm: 1600 }],
    })
  })

  it('sees a size through brackets and trailing punctuation', () => {
    expect(parseQuerySizes('desk (1600)')).toEqual({ text: 'desk', sizes: [{ literal: '1600', mm: 1600 }] })
    expect(parseQuerySizes('160 cm, white')).toEqual({ text: 'white', sizes: [{ literal: '160 cm', mm: 1600 }] })
  })

  it('pulls the size out from anywhere, keeping the other words in order', () => {
    expect(parseQuerySizes('1600 white bench desk')).toEqual({
      text: 'white bench desk',
      sizes: [{ literal: '1600', mm: 1600 }],
    })
    expect(parseQuerySizes('white 1800 desk')).toEqual({
      text: 'white desk',
      sizes: [{ literal: '1800', mm: 1800 }],
    })
  })

  it.each([
    ['a seat count', 'desk for 4 people'],
    ['a small number', '2 person bench'],
    ['a number too big for furniture', '8000 desk'],
    ['a decimal with no unit', '1.6 desk'],
    ['a product code', 'OSL0103'],
  ])('leaves %s as a word', (_label, q) => {
    expect(parseQuerySizes(q)).toEqual({ text: q, sizes: [] })
  })

  it.each([
    ['a quoted phrase', '"1600 desk"'],
    ['a negated term', 'desk -1600'],
    ['the or operator', '1600 or 1800'],
  ])('does not touch %s', (_label, q) => {
    expect(parseQuerySizes(q)).toEqual({ text: q, sizes: [] })
  })

  it('agrees with the indexer on the canonical word', () => {
    const [size] = parseQuerySizes('1.6m').sizes
    expect(size && sizeToken(size.mm)).toBe(tokensIn('160cm')[0])
  })
})
