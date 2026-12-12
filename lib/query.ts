import { prisma } from '@/lib/db/prisma'
import { Prisma } from '@prisma/client'
import { getInstalledManifests } from '@/lib/modules/live-status'
import { getSearchSettings } from './settings'
import { listAvailableSources } from './indexer'
import { parseQuery, strictTsQuery, looseTsQuery, termTsQueries, codePiecesTsQuery, type ParsedQuery } from './tsquery'
import type { CodeAccess, SearchHit, SearchSourceKey } from './types'
import { codeAccessFor, isSearchSourceKey } from './types'

export type SnippetLength = 'short' | 'medium' | 'long'

export type SearchQueryOptions = {
  q: string
  // Empty = every enabled source. Values are intersected with the enabled +
  // available set, so a stale block config can never resurface a disabled source.
  sources?: SearchSourceKey[]
  // True when the requester has a session (admin or member) - widens results
  // to tier 'members' documents (members-only boards, members-only profiles).
  includeMembersTier: boolean
  // True when the requester is signed-in staff with shop access - lets the
  // staff-only product code switches apply (see ProductCodeSearch).
  isShopStaff: boolean
  limit: number
  offset: number
  sort?: 'relevance' | 'newest'
  highlight?: boolean
  snippetLength?: SnippetLength
}

export type SearchQueryResult = {
  hits: SearchHit[]
  total: number
  // The sources actually searched after enablement/availability/shop-gate filtering.
  sources: SearchSourceKey[]
  // True when nothing matched every word and these hits come from the relaxed
  // any-word retry. Callers logging analytics must treat it as a nil result:
  // the owner's "searches that found nothing" report is the point of the log,
  // and near misses would otherwise quietly stop appearing in it.
  relaxed: boolean
  // How many documents matched every word. Equal to `total` unless products
  // from a looser match were added below a word-perfect match that found none
  // (see searchDocuments) - the log counts what the words found, not the help.
  strictTotal: number
}

const HEADLINE_OPTIONS: Record<SnippetLength, string> = {
  short: 'MaxWords=12, MinWords=5, StartSel=«, StopSel=», ShortWord=2',
  medium: 'MaxWords=28, MinWords=12, StartSel=«, StopSel=», ShortWord=2',
  long: 'MaxWords=48, MinWords=20, StartSel=«, StopSel=», ShortWord=2',
}

// When the shop is CLOSED its content vanishes from results at query time
// (mirrors modules/shop/lib/robots.ts + sitemap.ts). Read with raw SQL and a
// guard: shop may not be installed, in which case the table does not exist.
async function shopGateClosed(): Promise<boolean> {
  try {
    const rows = await prisma.$queryRaw<Array<{ status: string | null }>>`
      SELECT "config"->>'shopStatus' AS status FROM "shp_settings" WHERE "id" = 'singleton' LIMIT 1
    `
    return rows[0]?.status === 'CLOSED'
  } catch {
    return false
  }
}

async function shopCurrencySymbol(): Promise<string> {
  try {
    const rows = await prisma.$queryRaw<Array<{ symbol: string | null }>>`
      SELECT "config"->>'currencySymbol' AS symbol FROM "shp_settings" WHERE "id" = 'singleton' LIMIT 1
    `
    return rows[0]?.symbol || '£'
  } catch {
    return '£'
  }
}

// A companion module (shop-variations) that prices some products itself,
// answering shop's `shop.product-card-prices` extension point with the cheapest
// a shopper could pay. Mirrors modules/shop/lib/card-price.ts, but resolved
// through the core registry directly: importing shop's lib would break builds
// without shop.
type CardFromPrice = { price: string; varies: boolean }
type CardPriceProvider = { fromPrices: (productIds: string[]) => Promise<Record<string, CardFromPrice>> }

const CARD_PRICE_POINT = 'shop.product-card-prices'

// Shop's `shop.product-listability` point, resolved the same way and for the
// same reason: a shop can be set to hide sold-out products from its listings,
// and a search box that turns up what every category page refuses to would make
// a liar of the setting. Shop answers for whoever is asking, so signed-in staff
// still find them while shoppers do not.
type ListabilityProvider = { hiddenProductIds: (productIds: string[]) => Promise<string[]> }

const LISTABILITY_POINT = 'shop.product-listability'

async function resolveHiddenProductIds(productIds: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  if (productIds.length === 0) return out
  // Dynamic on purpose: a static edge from here to the generated registry
  // closes an import cycle, because the registry imports this module's own
  // contributed components and they reach back to this file. Turbopack can
  // fail a production build on that with "Cannot access 'x' before
  // initialization" while every local check stays green. See
  // scripts/check-import-cycles.mjs.
  const { modulePublicExtensionPointComponents: moduleExtensionPointComponents } =
    await import('@/lib/modules/extension-points.public')
  const providers = (moduleExtensionPointComponents[LISTABILITY_POINT] ?? {}) as Record<string, ListabilityProvider>
  if (Object.keys(providers).length === 0) return out

  const modules = await getInstalledManifests()
  for (const mod of modules) {
    const manifest = mod.manifest as { extensionPoints?: Array<{ point: string; id: string }> } | null
    for (const entry of manifest?.extensionPoints ?? []) {
      if (entry.point !== LISTABILITY_POINT) continue
      const provider = providers[entry.id]
      if (!provider) continue
      try {
        for (const id of await provider.hiddenProductIds(productIds)) out.add(id)
      } catch {
        // A provider that throws hides nothing rather than everything: results
        // stay as they were on a shop without the setting switched on.
      }
    }
  }
  return out
}

async function resolveFromPrices(productIds: string[]): Promise<Map<string, CardFromPrice>> {
  const out = new Map<string, CardFromPrice>()
  if (productIds.length === 0) return out
  const { modulePublicExtensionPointComponents: moduleExtensionPointComponents } =
    await import('@/lib/modules/extension-points.public')
  const providers = (moduleExtensionPointComponents[CARD_PRICE_POINT] ?? {}) as Record<string, CardPriceProvider>
  if (Object.keys(providers).length === 0) return out

  const modules = await getInstalledManifests()
  for (const mod of modules) {
    const manifest = mod.manifest as { extensionPoints?: Array<{ point: string; id: string }> } | null
    for (const entry of manifest?.extensionPoints ?? []) {
      if (entry.point !== CARD_PRICE_POINT) continue
      const provider = providers[entry.id]
      if (!provider) continue
      try {
        const priced = await provider.fromPrices(productIds)
        for (const [id, price] of Object.entries(priced)) {
          if (!out.has(id)) out.set(id, price)
        }
      } catch {
        // A provider that throws must not blank results: its products just
        // show shop's own price, exactly as on the storefront grid.
      }
    }
  }
  return out
}

// The products of a candidate list a shopper may actually be shown right now:
// ACTIVE, not hidden from the catalogue, and not one the shop is keeping off
// its listings for being out of stock. Asked live wherever product ids leave
// this file, because the index stores none of it and lags all of it.
type ListableProduct = { price: string; sale_price: string | null; draft: boolean }

// `staffDrafts`: this searcher may be shown drafts (staff, with the setting on).
// The index only says what a product WAS when indexed; a product published or
// pulled back to draft since is judged by what it is now.
async function listableProducts(productIds: string[], staffDrafts: boolean): Promise<Map<string, ListableProduct>> {
  const statusSql = staffDrafts ? Prisma.sql`"status" IN ('ACTIVE', 'DRAFT')` : Prisma.sql`"status" = 'ACTIVE'`
  const [rows, hidden] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string; price: string; sale_price: string | null; status: string }>>`
      SELECT "id", "price"::text AS price, "sale_price"::text AS sale_price, "status"
      FROM "shp_products"
      WHERE "id" = ANY(${productIds}) AND ${statusSql} AND "catalogue_hidden" = false
    `,
    resolveHiddenProductIds(productIds),
  ])
  const out = new Map<string, ListableProduct>()
  for (const row of rows) {
    if (hidden.has(row.id)) continue
    out.set(row.id, { price: row.price, sale_price: row.sale_price, draft: row.status === 'DRAFT' })
  }
  return out
}

// Which index tiers this searcher may see.
function tierSqlFor(includeMembersTier: boolean, staffDrafts: boolean): Prisma.Sql {
  const tiers = ['public', ...(includeMembersTier ? ['members'] : []), ...(staffDrafts ? ['staff'] : [])]
  return Prisma.sql`d."tier" IN (${Prisma.join(tiers)})`
}

// Live price/visibility for product hits. The index never stores money or
// stock: prices move (sales, sheet imports) while the index sleeps. A product
// that is no longer publicly visible is dropped here even if the index lags.
async function enrichProductHits(hits: SearchHit[], staffDrafts: boolean): Promise<SearchHit[]> {
  const productIds = hits.filter((h) => h.source === 'shop-product').map((h) => h.entityId)
  if (productIds.length === 0) return hits
  try {
    const [byId, symbol, fromPrices] = await Promise.all([
      listableProducts(productIds, staffDrafts),
      shopCurrencySymbol(),
      resolveFromPrices(productIds),
    ])
    const out: SearchHit[] = []
    for (const hit of hits) {
      if (hit.source !== 'shop-product') {
        out.push(hit)
        continue
      }
      const row = byId.get(hit.entityId)
      if (!row) continue
      // A product priced by a companion module (variations) shows the cheapest
      // variation - a variant parent's own price is 0 and never shown anywhere.
      // Matches the storefront card exactly (modules/shop/lib/card-template.tsx).
      const from = fromPrices.get(hit.entityId)
      out.push({
        ...hit,
        ...(row.draft ? { draft: true } : {}),
        price: from
          ? { now: from.price, was: null, symbol, from: from.varies }
          : {
              now: row.sale_price ?? row.price,
              was: row.sale_price ? row.price : null,
              symbol,
            },
      })
    }
    return out
  } catch {
    // Shop table vanished mid-query (uninstall race): drop product hits.
    return hits.filter((h) => h.source !== 'shop-product')
  }
}

// Someone typing a product's name wants that product, not the best-ranked
// document that happens to mention it. ts_rank_cd alone cannot deliver that:
// it rewards repetition, so a long body beats a short exact title. The tiers
// are far enough apart that a title match always outranks a body match.
function titleBoost(q: string): Prisma.Sql {
  return Prisma.sql`
    CASE
      WHEN lower(d."title") = lower(${q}) THEN 1000
      WHEN left(lower(d."title"), length(${q})) = lower(${q}) THEN 100
      WHEN position(lower(${q}) IN lower(d."title")) > 0 THEN 10
      ELSE 0
    END
  `
}

// The share of a search's terms the title holds, 0 to 1. titleBoost only
// fires when the whole search sits in the title, which a longer search such as
// "1600 white bench desk" never does - so without this, an article using the
// phrase word for word outranked "White Bench Desk" listings that offer the
// size, because ts_rank_cd scores the article's tight phrase over listings
// that spread the same words across title and description. Title words are
// the A-weighted lexemes of the stored vector, so this needs no extra column.
const TITLE_COVERAGE_WEIGHT = 5

function titleCoverage(language: string, parsed: ParsedQuery): Prisma.Sql {
  const terms = termTsQueries(language, parsed)
  if (terms.length === 0) return Prisma.sql`0`
  const hits = terms.map((t) => Prisma.sql`(CASE WHEN ts_filter(d."search_vector", '{a}') @@ ${t} THEN 1 ELSE 0 END)`)
  const counted = terms.map((t) => Prisma.sql`(CASE WHEN numnode(${t}) > 0 THEN 1 ELSE 0 END)`)
  return Prisma.sql`((${Prisma.join(hits, ' + ')})::float8 / GREATEST(1, ${Prisma.join(counted, ' + ')}))`
}

// Product codes live in vectors of their own (see lib/indexer.ts), joined to a
// search only when the settings let this searcher match on them.
function codeVectors(access: CodeAccess): Prisma.Sql[] {
  const out: Prisma.Sql[] = []
  if (access.sku) out.push(Prisma.sql`COALESCE(d."code_vector", ''::tsvector)`)
  if (access.saleSku) out.push(Prisma.sql`COALESCE(d."sale_code_vector", ''::tsvector)`)
  return out
}

// Everything this search may match on, as one vector - for ranking and for the
// final check of a split match. Never used to FIND rows: a concatenation has
// no index, so matchSql below finds candidates through the column indexes.
function searchableVector(access: CodeAccess): Prisma.Sql {
  const codes = codeVectors(access)
  if (codes.length === 0) return Prisma.sql`d."search_vector"`
  return Prisma.sql`(d."search_vector" || ${Prisma.join(codes, ' || ')})`
}

// Whether a document matches. With no codes allowed this is exactly the old
// single-index match. With codes, each vector is tried on its own (each has a
// GIN index), plus one arm for a search split between text and codes - "DS-CLR-1
// walnut" - which nets candidates by any piece of the search in a code vector
// and then checks the whole search against the joined vector.
function matchSql(access: CodeAccess, tq: () => Prisma.Sql, pieces: (() => Prisma.Sql) | null): Prisma.Sql {
  const codes = codeVectors(access)
  if (codes.length === 0) return Prisma.sql`d."search_vector" @@ ${tq()}`
  const arms = [Prisma.sql`d."search_vector" @@ ${tq()}`, ...codes.map((c) => Prisma.sql`${c} @@ ${tq()}`)]
  if (pieces) {
    const netted = codes.map((c) => Prisma.sql`${c} @@ ${pieces()}`)
    arms.push(Prisma.sql`((${Prisma.join(netted, ' OR ')}) AND ${searchableVector(access)} @@ ${tq()})`)
  }
  return Prisma.sql`(${Prisma.join(arms, ' OR ')})`
}

// The one relevance figure, shared by the paged query and the product-id sweep
// behind the filter grid, so the two can never disagree about which product
// comes first. `tq` is a fresh tsquery expression - Prisma re-binds parameters
// per use site, so each caller passes its own. The coverage tier stays below
// titleBoost's lowest, so a title holding the whole search still comes first.
function relevance(tq: Prisma.Sql, weightsJson: string, q: string, language: string, parsed: ParsedQuery, access: CodeAccess): Prisma.Sql {
  return Prisma.sql`
    (ts_rank_cd(${searchableVector(access)}, ${tq})
      * COALESCE((${weightsJson}::jsonb->>d."source")::numeric, 1)
      + ${titleBoost(q)}
      + ${TITLE_COVERAGE_WEIGHT} * ${titleCoverage(language, parsed)})::float8
  `
}

export async function resolveSearchableSources(requested?: SearchSourceKey[]): Promise<SearchSourceKey[]> {
  const availableList = await listAvailableSources()
  let keys = availableList.filter((s) => s.enabled).map((s) => s.key)
  if (requested?.length) keys = keys.filter((k) => requested.includes(k))
  if (keys.some((k) => k.startsWith('shop-')) && (await shopGateClosed())) {
    keys = keys.filter((k) => !k.startsWith('shop-'))
  }
  return keys
}

export function parseSourcesParam(raw: string | null | undefined): SearchSourceKey[] {
  if (!raw) return []
  return raw.split(',').map((s) => s.trim()).filter(isSearchSourceKey)
}

export async function searchDocuments(opts: SearchQueryOptions): Promise<SearchQueryResult> {
  const q = opts.q.trim()
  if (!q) return { hits: [], total: 0, sources: [], relaxed: false, strictTotal: 0 }

  const sources = await resolveSearchableSources(opts.sources)
  if (sources.length === 0) return { hits: [], total: 0, sources: [], relaxed: false, strictTotal: 0 }

  const settings = await getSearchSettings()
  const lang = settings.language
  const weightsJson = JSON.stringify(settings.weights)
  const access = codeAccessFor(settings.productCodes, opts.isShopStaff)
  const staffDrafts = opts.isShopStaff && settings.draftsForStaff
  const tierSql = tierSqlFor(opts.includeMembersTier, staffDrafts)
  const sourcesSql = Prisma.sql`d."source" IN (${Prisma.join(sources)})`
  const limit = Math.max(1, Math.min(50, opts.limit))
  const offset = Math.max(0, opts.offset)
  const snippetLength = opts.snippetLength ?? 'medium'

  const orderSql = opts.sort === 'newest'
    ? Prisma.sql`d."source_updated_at" DESC NULLS LAST, rank DESC`
    : Prisma.sql`rank DESC, d."source_updated_at" DESC NULLS LAST`

  const parsed = parseQuery(q)
  const strictTq = () => strictTsQuery(lang, parsed)
  const loose = looseTsQuery(lang, parsed)
  const looseTq = loose ? () => loose : null
  const piecesTq = codePiecesTsQuery(lang, q)
  const pieces = piecesTq ? () => piecesTq : null
  // An any-term search needs no split arm: any one term is wholly in one vector.
  const matches = (tq: () => Prisma.Sql) => matchSql(access, tq, pieces)
  const matchesAny = (tq: () => Prisma.Sql) => matchSql(access, tq, null)

  // Every part is a factory so each use site builds its own fragment, as the
  // single-expression version of this did. `first` floats the rows it is true
  // for above the rest, whatever the sort.
  const run = async (pass: {
    match: () => Prisma.Sql
    rank: () => Prisma.Sql
    headlineTq: () => Prisma.Sql
    first?: () => Prisma.Sql
  }) => {
    const headlineSql = opts.highlight
      ? Prisma.sql`ts_headline(${lang}::regconfig, left(d."body", 30000), ${pass.headlineTq()}, ${HEADLINE_OPTIONS[snippetLength]})`
      : Prisma.sql`NULL::text`
    const firstSql = pass.first ? Prisma.sql`(${pass.first()}) DESC, ` : Prisma.empty
    return Promise.all([
      prisma.$queryRaw<Array<Record<string, unknown>>>`
        SELECT d."source", d."entity_id", d."title", d."url", d."image_url", d."excerpt",
               d."extra", d."source_updated_at",
               ${pass.rank()} AS rank,
               ${headlineSql} AS snippet
        FROM "srch_documents" d
        WHERE ${sourcesSql} AND ${tierSql} AND ${pass.match()}
        ORDER BY ${firstSql}${orderSql}
        LIMIT ${limit} OFFSET ${offset}
      `,
      prisma.$queryRaw<Array<{ total: bigint; products: bigint }>>`
        SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE d."source" = 'shop-product') AS products
        FROM "srch_documents" d
        WHERE ${sourcesSql} AND ${tierSql} AND ${pass.match()}
      `,
    ])
  }

  let rows: Array<Record<string, unknown>>
  let total: number
  let strictTotal: number
  let relaxed = false
  try {
    let countRows: Array<{ total: bigint; products: bigint }>
    ;[rows, countRows] = await run({
      match: () => matches(strictTq),
      rank: () => relevance(strictTq(), weightsJson, q, lang, parsed, access),
      headlineTq: strictTq,
    })
    total = strictTotal = Number(countRows[0]?.total ?? 0)
    const strictProducts = Number(countRows[0]?.products ?? 0)

    if (strictTotal === 0 && looseTq) {
      // Every term required found nothing - retry on any term before giving up.
      const [looseRows, looseCount] = await run({
        match: () => matchesAny(looseTq),
        rank: () => relevance(looseTq(), weightsJson, q, lang, parsed, access),
        headlineTq: looseTq,
      })
      if (Number(looseCount[0]?.total ?? 0) > 0) {
        ;[rows, total, relaxed] = [looseRows, Number(looseCount[0]?.total ?? 0), true]
      }
    } else if (strictProducts === 0 && looseTq && sources.includes('shop-product')) {
      // Every word matched something, but no product - typically an article
      // that happens to use the exact phrase, while the listings that answer
      // it miss on one stray word. Products from the any-term match go in
      // below the word-perfect hits rather than not at all; nothing else is
      // loosened, so a search that was about articles stays about articles.
      const [mixedRows, mixedCount] = await run({
        match: () => Prisma.sql`(${matches(strictTq)} OR (d."source" = 'shop-product' AND ${matchesAny(looseTq)}))`,
        rank: () => Prisma.sql`CASE WHEN ${matches(strictTq)} THEN ${relevance(strictTq(), weightsJson, q, lang, parsed, access)} ELSE ${relevance(looseTq(), weightsJson, q, lang, parsed, access)} END`,
        headlineTq: looseTq,
        first: () => matches(strictTq),
      })
      if (Number(mixedCount[0]?.products ?? 0) > 0) {
        ;[rows, total] = [mixedRows, Number(mixedCount[0]?.total ?? 0)]
      }
    }
  } catch {
    // A malformed tsquery must never 500 a public page - no results instead.
    return { hits: [], total: 0, sources, relaxed: false, strictTotal: 0 }
  }

  const hits: SearchHit[] = rows.map((r) => ({
    source: r.source as SearchSourceKey,
    entityId: r.entity_id as string,
    title: r.title as string,
    url: r.url as string,
    imageUrl: (r.image_url as string | null) ?? null,
    excerpt: (r.excerpt as string | null) ?? null,
    snippet: (r.snippet as string | null) ?? null,
    extra: (r.extra as Record<string, unknown> | null) ?? null,
    date: r.source_updated_at ? (r.source_updated_at as Date).toISOString() : null,
    price: null,
    rank: Number(r.rank ?? 0),
  }))

  return {
    hits: await enrichProductHits(hits, staffDrafts),
    total,
    sources,
    relaxed,
    strictTotal,
  }
}

// Every product the query matches, in the same relevance order the paged query
// would put them in, capped. This is what the filter grid on the results page is
// built over: a panel offering "Blue" that only knew about page one of the
// results would hide the blue product on page two, which is precisely the thing
// a shopper was filtering to find.
//
// The cap is the caller's, and it is a real limit rather than a page: past it
// the grid is over the most relevant N products and says so by having a "show
// more" that ends. Nothing above the cap was ever going to be scrolled to.
export async function searchProductIds(opts: {
  q: string
  includeMembersTier: boolean
  isShopStaff: boolean
  limit: number
}): Promise<string[]> {
  const q = opts.q.trim()
  if (!q) return []
  const sources = await resolveSearchableSources(['shop-product'])
  if (!sources.includes('shop-product')) return []

  const settings = await getSearchSettings()
  const lang = settings.language
  const weightsJson = JSON.stringify(settings.weights)
  const staffDrafts = opts.isShopStaff && settings.draftsForStaff
  const tierSql = tierSqlFor(opts.includeMembersTier, staffDrafts)
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit) || 1))
  const parsed = parseQuery(q)
  const access = codeAccessFor(settings.productCodes, opts.isShopStaff)
  const piecesTq = codePiecesTsQuery(lang, q)
  const pieces = piecesTq ? () => piecesTq : null

  const run = (makeTq: () => Prisma.Sql, split: (() => Prisma.Sql) | null) => prisma.$queryRaw<Array<{ entity_id: string }>>`
    SELECT d."entity_id"
    FROM "srch_documents" d
    WHERE d."source" = 'shop-product' AND ${tierSql} AND ${matchSql(access, makeTq, split)}
    ORDER BY ${relevance(makeTq(), weightsJson, q, lang, parsed, access)} DESC, d."source_updated_at" DESC NULLS LAST
    LIMIT ${limit}
  `

  let rows: Array<{ entity_id: string }>
  try {
    rows = await run(() => strictTsQuery(lang, parsed), pieces)
    // Every term required found no product - retry on any term, as the paged
    // query does, so the grid holds the same products the list would. Here
    // that covers both of its fallbacks: nothing at all, and articles only.
    const loose = looseTsQuery(lang, parsed)
    if (rows.length === 0 && loose) rows = await run(() => loose, null)
  } catch {
    // A malformed tsquery must never 500 a public page.
    return []
  }
  if (rows.length === 0) return []

  const ids = rows.map((r) => r.entity_id)
  try {
    const listable = await listableProducts(ids, staffDrafts)
    return ids.filter((id) => listable.has(id))
  } catch {
    // Shop table vanished mid-query (uninstall race): no product grid.
    return []
  }
}
