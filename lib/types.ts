export type PuckData = { root?: unknown; content?: unknown[]; zones?: Record<string, unknown[]> }

export const SEARCH_SOURCE_KEYS = [
  'page',
  'shop-product',
  'shop-category',
  'shop-collection',
  'gazette-post',
  'directory-entry',
  'boards-thread',
  'member',
] as const

export type SearchSourceKey = (typeof SEARCH_SOURCE_KEYS)[number]

export function isSearchSourceKey(value: string): value is SearchSourceKey {
  return (SEARCH_SOURCE_KEYS as readonly string[]).includes(value)
}

// Badge label shown on result rows/cards per source.
export const SOURCE_LABELS: Record<SearchSourceKey, string> = {
  'page': 'Page',
  'shop-product': 'Product',
  'shop-category': 'Category',
  'shop-collection': 'Collection',
  'gazette-post': 'Article',
  'directory-entry': 'Directory',
  'boards-thread': 'Forum',
  'member': 'Member',
}

// 'staff': draft products, returned only to signed-in shop staff and only
// while the settings say staff find drafts.
export type SearchTier = 'public' | 'members' | 'staff'

// One entity as handed from an adapter to the indexer.
export type SearchDocument = {
  source: SearchSourceKey
  entityId: string
  title: string
  excerpt: string | null
  body: string
  url: string
  imageUrl: string | null
  extra: Record<string, unknown> | null
  tier: SearchTier
  sourceUpdatedAt: Date | null
  // Product codes, indexed apart from the body so whether a search can see
  // them is decided per search (see ProductCodeSearch). Space-separated.
  codes?: string
  saleCodes?: string
}

export type SearchSettings = {
  id: string
  language: string
  sources: Partial<Record<SearchSourceKey, boolean>>
  weights: Partial<Record<SearchSourceKey, number>>
  queryLogging: boolean
  logRetentionDays: number
  excerptLength: number
  productCodes: ProductCodeSearch
  // Staff (signed in, shop access) find draft products too.
  draftsForStaff: boolean
  lastIndexAt: Date | null
  updatedAt: Date
}

// Who may find a product by typing its code. Staff (a signed-in user with shop
// access) can always do whatever shoppers can; their own switches only ever add.
export type ProductCodeSearch = {
  skuPublic: boolean
  saleSkuPublic: boolean
  skuStaff: boolean
  saleSkuStaff: boolean
}

export const DEFAULT_PRODUCT_CODE_SEARCH: ProductCodeSearch = {
  skuPublic: true,
  saleSkuPublic: false,
  skuStaff: true,
  saleSkuStaff: false,
}

// The codes one search may match on, worked out from the settings and whether
// the person searching is staff.
export type CodeAccess = { sku: boolean; saleSku: boolean }

export function codeAccessFor(settings: ProductCodeSearch, isStaff: boolean): CodeAccess {
  return {
    sku: settings.skuPublic || (isStaff && settings.skuStaff),
    saleSku: settings.saleSkuPublic || (isStaff && settings.saleSkuStaff),
  }
}

// One hit as returned by lib/query.ts. `snippet` carries « » markers around
// matched words (see SNIPPET_START/SNIPPET_END) - renderers escape the text and
// swap the markers for <mark>, never trusting the string as HTML.
export type SearchHit = {
  source: SearchSourceKey
  entityId: string
  title: string
  url: string
  imageUrl: string | null
  excerpt: string | null
  snippet: string | null
  extra: Record<string, unknown> | null
  date: string | null
  // `from` marks a genuine price range (a product whose variations differ in
  // price): the renderer prefixes "From" and `now` is the cheapest variation.
  price: { now: string; was: string | null; symbol: string; from?: boolean } | null
  // A draft product, only ever in a staff member's results. Badged as such.
  draft?: boolean
  rank: number
}

export const SNIPPET_START = '«'
export const SNIPPET_END = '»'

// Postgres ships these text-search configurations by default; the language
// setting is constrained to this list so it can be safely cast to regconfig.
// Lives here (not lib/settings.ts) because the admin settings tab is a client
// component and must not transitively reach lib/db/prisma.
export const ALLOWED_LANGUAGES = [
  'simple', 'danish', 'dutch', 'english', 'finnish', 'french', 'german',
  'hungarian', 'italian', 'norwegian', 'portuguese', 'romanian', 'russian',
  'spanish', 'swedish', 'turkish',
] as const

export function isAllowedLanguage(value: string): boolean {
  return (ALLOWED_LANGUAGES as readonly string[]).includes(value)
}
