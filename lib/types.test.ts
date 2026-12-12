import { describe, it, expect } from 'vitest'
import { codeAccessFor, DEFAULT_PRODUCT_CODE_SEARCH } from './types'

describe('codeAccessFor', () => {
  it('defaults: SKU for everyone, sale SKU for nobody', () => {
    expect(codeAccessFor(DEFAULT_PRODUCT_CODE_SEARCH, false)).toEqual({ sku: true, saleSku: false })
    expect(codeAccessFor(DEFAULT_PRODUCT_CODE_SEARCH, true)).toEqual({ sku: true, saleSku: false })
  })

  it('staff switches only ever add to what shoppers get', () => {
    const settings = { skuPublic: false, saleSkuPublic: false, skuStaff: true, saleSkuStaff: true }
    expect(codeAccessFor(settings, false)).toEqual({ sku: false, saleSku: false })
    expect(codeAccessFor(settings, true)).toEqual({ sku: true, saleSku: true })
  })

  it('a shopper switch covers staff even with the staff box clear', () => {
    const settings = { skuPublic: true, saleSkuPublic: true, skuStaff: false, saleSkuStaff: false }
    expect(codeAccessFor(settings, true)).toEqual({ sku: true, saleSku: true })
  })
})
