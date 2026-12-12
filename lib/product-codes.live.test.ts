import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TestDatabase, TestRole, VpsConfig } from '@/lib/backup/vps-database'

// The product code search, ACTUALLY EXECUTED by Postgres: the migrations, the
// shop adapter's read, the indexer's write and every shape of match the query
// builds (codes off, SKU only, sale SKU only, both, split across text and
// codes). `tsc`, `eslint` and `npm test` never run a query, and the build gate
// never does either - see the module memory on raw SQL.
//
// Provisions its OWN throwaway database on the self-hosted Postgres VPS
// (`cactus_rt_*`, owned by a throwaway role, dropped afterwards). Skipped unless
// opted into, on its own or with the other live suites:
//
//   npm run test:search-sql
//   npm run test:ledger-guards
//
// A SKIP IS A FAIL for a release that touches this module's SQL.
const shouldRun = process.env.RUN_SEARCH_SQL === '1' || process.env.RUN_LEDGER_GUARDS === '1'
const suite = shouldRun ? describe : describe.skip

// No core tables in the throwaway database: the installed-module lookups answer
// "nothing installed" and the source list is the two this test indexes.
vi.mock('@/lib/modules/live-status', () => ({
  INSTALLED_MODULE_WHERE: {},
  getInstalledManifests: async () => [],
}))
vi.mock('./indexer', async (importOriginal) => {
  const original = await importOriginal<typeof import('./indexer')>()
  return {
    ...original,
    listAvailableSources: async () => [
      { key: 'shop-product', label: 'Products', enabled: true },
      { key: 'page', label: 'Pages', enabled: true },
    ],
  }
})

function migrationSql(): string[] {
  const dir = path.join(process.cwd(), 'modules', 'search', 'migrations')
  return readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .flatMap((file) =>
      readFileSync(path.join(dir, file), 'utf8')
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(/;\s*\n/)
        .map((statement) => statement.trim())
        .filter(Boolean),
    )
}

// Just the shop columns and tables the search module reads, in shop's shapes.
const SHOP_SQL = [
  `CREATE TABLE "shp_products" (
    "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "slug" TEXT NOT NULL, "sku" TEXT, "sale_sku" TEXT,
    "short_description" TEXT, "description" TEXT, "description_puck" JSONB,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE', "catalogue_hidden" BOOLEAN NOT NULL DEFAULT false,
    "price" NUMERIC(10,2) NOT NULL DEFAULT 0, "sale_price" NUMERIC(10,2),
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE TABLE "shp_product_media" ("product_id" TEXT, "url" TEXT, "type" TEXT, "alt_text" TEXT, "is_primary" BOOLEAN DEFAULT false, "position" INT DEFAULT 0)`,
  `CREATE TABLE "shp_categories" ("id" TEXT PRIMARY KEY, "name" TEXT)`,
  `CREATE TABLE "shp_product_categories" ("product_id" TEXT, "category_id" TEXT)`,
  `CREATE TABLE "shp_tags" ("id" TEXT PRIMARY KEY, "name" TEXT)`,
  `CREATE TABLE "shp_product_tags" ("product_id" TEXT, "tag_id" TEXT)`,
]

suite('search product codes, against a real Postgres', () => {
  let cfg: VpsConfig
  let role: TestRole
  let database: TestDatabase
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const dbName = `cactus_rt_search_${stamp}`
  const roleName = `cactus_rt_role_search_${stamp}`

  type Loaded = {
    prisma: typeof import('@/lib/db/prisma')
    settings: typeof import('./settings')
    indexer: typeof import('./indexer')
    query: typeof import('./query')
    shop: typeof import('./adapters/shop')
  }
  let mod: Loaded
  let vps: typeof import('@/lib/backup/vps-database')

  beforeAll(async () => {
    vps = await import('@/lib/backup/vps-database')
    cfg = vps.vpsConfigFromEnv()
    role = await vps.createTestRole(cfg, roleName)
    database = await vps.createTestDatabase(cfg, dbName, role)
    process.env.DATABASE_URL = database.connectionUri
    process.env.DIRECT_URL = database.connectionUri

    mod = {
      prisma: await import('@/lib/db/prisma'),
      settings: await import('./settings'),
      indexer: await import('./indexer'),
      query: await import('./query'),
      shop: await import('./adapters/shop'),
    }
    const db = mod.prisma.prisma
    for (let attempt = 0; ; attempt++) {
      try {
        await db.$queryRawUnsafe('SELECT 1')
        break
      } catch (err) {
        if (attempt >= 15) throw err
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
    for (const statement of migrationSql()) await db.$executeRawUnsafe(statement)
    for (const statement of SHOP_SQL) await db.$executeRawUnsafe(statement)

    await db.$executeRawUnsafe(`INSERT INTO "shp_products" ("id", "name", "slug", "sku", "sale_sku", "short_description", "price") VALUES
      ('p-desk', 'White Bench Desk', 'white-bench-desk', 'DSK-1600-W', 'CLR-99X', 'A long white bench desk.', 300),
      ('p-ped', 'Walnut Pedestal', 'walnut-pedestal', 'PED-22', NULL, 'Three drawers in walnut.', 150)`)
    await db.$executeRawUnsafe(`INSERT INTO "shp_products" ("id", "name", "slug", "sku", "status", "short_description", "price") VALUES
      ('p-draft', 'Maple Cantilever Desk', 'maple-cantilever-desk', 'MCD-140', 'DRAFT', 'Not on sale yet.', 400),
      ('p-gone', 'Archived Stool', 'archived-stool', 'ARC-1', 'ARCHIVED', 'Long gone.', 20)`)
    const ids = await mod.shop.shopProductAdapter.listIds()
    expect([...ids].sort()).toEqual(['p-desk', 'p-draft', 'p-ped'])
    const docs = await mod.shop.shopProductAdapter.fetchDocuments(ids, { excerptLength: 160 })
    expect(docs).toHaveLength(3)
    expect(docs.find((d) => d.entityId === 'p-draft')?.tier).toBe('staff')
    for (const doc of docs) await mod.indexer.upsertDocument(doc, 'english')
  }, 300_000)

  afterAll(async () => {
    await mod?.prisma.prisma.$disconnect().catch(() => {})
    if (!cfg) return
    if (database) await vps.dropTestDatabase(cfg, database.name).catch(() => {})
    if (role) await vps.dropTestRole(cfg, role.name).catch(() => {})
  }, 300_000)

  const ids = async (q: string, isShopStaff: boolean) => {
    const result = await mod.query.searchDocuments({ q, includeMembersTier: isShopStaff, isShopStaff, limit: 10, offset: 0, highlight: true })
    return { ids: result.hits.map((h) => h.entityId), relaxed: result.relaxed, drafts: result.hits.filter((h) => h.draft).map((h) => h.entityId) }
  }
  const setCodes = (productCodes: Parameters<typeof mod.settings.updateSearchSettings>[0]['productCodes']) =>
    mod.settings.updateSearchSettings({ productCodes })

  it('migrations are idempotent', async () => {
    for (const statement of migrationSql()) await mod.prisma.prisma.$executeRawUnsafe(statement)
  })

  it('keeps codes out of the body and in vectors of their own', async () => {
    const rows = await mod.prisma.prisma.$queryRawUnsafe<Array<{ entity_id: string; body: string; codes: string; sale: string }>>(
      `SELECT "entity_id", "body", "code_vector"::text AS codes, "sale_code_vector"::text AS sale FROM "srch_documents" ORDER BY "entity_id"`,
    )
    const desk = rows.find((r) => r.entity_id === 'p-desk')!
    expect(desk.body).not.toContain('DSK-1600-W')
    expect(desk.body).not.toContain('CLR-99X')
    expect(desk.codes).toContain('dsk')
    expect(desk.sale).toContain('clr-99x')
  })

  it('defaults: everyone finds by SKU, nobody by sale SKU', async () => {
    const settings = await mod.settings.getSearchSettings()
    expect(settings.draftsForStaff).toBe(false)
    expect(settings.productCodes).toEqual({ skuPublic: true, saleSkuPublic: false, skuStaff: true, saleSkuStaff: false })
    expect((await ids('DSK-1600-W', false)).ids).toEqual(['p-desk'])
    expect((await ids('CLR-99X', false)).ids).toEqual([])
    expect((await ids('CLR-99X', true)).ids).toEqual([])
  })

  it('sale SKU for staff only', async () => {
    await setCodes({ saleSkuStaff: true })
    expect((await ids('CLR-99X', true)).ids).toEqual(['p-desk'])
    expect((await ids('CLR-99X', false)).ids).toEqual([])
    expect(await mod.query.searchProductIds({ q: 'CLR-99X', includeMembersTier: true, isShopStaff: true, limit: 50 })).toEqual(['p-desk'])
    expect(await mod.query.searchProductIds({ q: 'CLR-99X', includeMembersTier: false, isShopStaff: false, limit: 50 })).toEqual([])
  })

  it('sale SKU for everyone', async () => {
    await setCodes({ saleSkuPublic: true })
    expect((await ids('CLR-99X', false)).ids).toEqual(['p-desk'])
  })

  it('SKU switched off for shoppers, still on for staff', async () => {
    await setCodes({ skuPublic: false, skuStaff: true, saleSkuPublic: false, saleSkuStaff: false })
    expect((await ids('PED-22', false)).ids).toEqual([])
    expect((await ids('PED-22', true)).ids).toEqual(['p-ped'])
  })

  it('SKU switched off for everyone', async () => {
    await setCodes({ skuPublic: false, skuStaff: false })
    expect((await ids('PED-22', true)).ids).toEqual([])
    // Words still find it, with no codes in play at all.
    expect((await ids('walnut pedestal', false)).ids).toEqual(['p-ped'])
  })

  it('a search split between a code and words is a full match, not a near miss', async () => {
    await setCodes({ skuPublic: true, saleSkuPublic: true })
    const split = await ids('PED-22 walnut', false)
    expect(split).toEqual({ ids: ['p-ped'], relaxed: false, drafts: [] })
    const both = await ids('CLR-99X DSK-1600-W', false)
    expect(both).toEqual({ ids: ['p-desk'], relaxed: false, drafts: [] })
    expect(await mod.query.searchProductIds({ q: 'PED-22 walnut', includeMembersTier: false, isShopStaff: false, limit: 50 })).toEqual(['p-ped'])
  })

  it('every branch runs with both code vectors in play: relaxed and products-under-articles', async () => {
    // Nothing has every word: the any-word retry.
    const relaxed = await ids('PED-22 zebra', false)
    expect(relaxed.relaxed).toBe(true)
    expect(relaxed.ids).toContain('p-ped')
    // An article with every word and no product: products added below it.
    await mod.indexer.upsertDocument({
      source: 'page', entityId: 'pg-1', title: 'Walnut care', excerpt: null, body: 'Walnut and zebra wood care.',
      url: '/walnut-care', imageUrl: null, extra: null, tier: 'public', sourceUpdatedAt: null,
    }, 'english')
    const mixed = await ids('walnut zebra', false)
    expect(mixed.ids[0]).toBe('pg-1')
    expect(mixed.ids).toContain('p-ped')
  })

  it('drafts: nobody by default, staff only once switched on, never shoppers', async () => {
    await setCodes({ skuPublic: true, skuStaff: true })
    expect((await ids('maple cantilever', true)).ids).toEqual([])
    expect((await ids('MCD-140', true)).ids).toEqual([])
    await mod.settings.updateSearchSettings({ draftsForStaff: true })
    expect((await mod.settings.getSearchSettings()).draftsForStaff).toBe(true)
    expect(await ids('maple cantilever', true)).toEqual({ ids: ['p-draft'], relaxed: false, drafts: ['p-draft'] })
    expect((await ids('MCD-140', true)).drafts).toEqual(['p-draft'])
    expect((await ids('maple cantilever', false)).ids).toEqual([])
    expect((await ids('MCD-140', false)).ids).toEqual([])
    expect(await mod.query.searchProductIds({ q: 'MCD-140', includeMembersTier: true, isShopStaff: true, limit: 50 })).toEqual(['p-draft'])
    expect(await mod.query.searchProductIds({ q: 'MCD-140', includeMembersTier: false, isShopStaff: false, limit: 50 })).toEqual([])
  })

  it('a draft published since indexing is live for everyone, one pulled back is gone for shoppers', async () => {
    await mod.prisma.prisma.$executeRawUnsafe(`UPDATE "shp_products" SET "status" = 'ACTIVE' WHERE "id" = 'p-draft'`)
    expect((await ids('maple cantilever', true)).drafts).toEqual([])
    await mod.prisma.prisma.$executeRawUnsafe(`UPDATE "shp_products" SET "status" = 'DRAFT' WHERE "id" = 'p-ped'`)
    // Still indexed as public, but no longer live: a shopper loses it at once.
    expect((await ids('walnut pedestal', false)).ids).toEqual([])
    expect((await ids('walnut pedestal', true)).drafts).toEqual(['p-ped'])
  })
})
