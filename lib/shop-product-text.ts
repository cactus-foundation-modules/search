// The `search.shop-product-text` extension point: extra product codes a
// companion module wants a shop product to be findable by.
//
// The shop adapter indexes what shop's own tables hold. It cannot index what
// another module keeps somewhere else, and one thing in particular is worth
// having: shop-variations parks every supplier code on hidden child products
// that never become documents of their own, so a customer searching the code off
// their paperwork found nothing while the listing sat there unfound. A provider
// hands those codes back per product id and they are indexed against the
// parent, so the parent listing is the hit.
//
// Resolved through the core registry rather than by importing the provider
// module, exactly as lib/query.ts resolves shop.product-card-prices: a static
// cross-module import breaks every build without that module installed.
import { getInstalledManifests } from '@/lib/modules/live-status'

// The words are product codes, and they are indexed as codes: apart from the
// body, so the search settings decide per search who may match on them.
// `textFor` answers with SKUs; `saleTextFor`, optional so a provider written
// before it still works, with sale SKUs.
type ShopProductTextProvider = {
  textFor: (productIds: string[]) => Promise<Record<string, string>>
  saleTextFor?: (productIds: string[]) => Promise<Record<string, string>>
  // Product ids whose extra text changed since a time - the provider's own
  // rows move without the product's `updated_at` moving, so an incremental
  // run would otherwise never revisit them.
  changedSince: (since: Date) => Promise<string[]>
}

const POINT = 'search.shop-product-text'

async function providers(): Promise<ShopProductTextProvider[]> {
  // Dynamic on purpose: a static edge from here to the generated registry
  // closes an import cycle, because the registry imports this module's own
  // contributed components and they reach back to this file. Turbopack can
  // fail a production build on that with "Cannot access 'x' before
  // initialization" while every local check stays green. See
  // scripts/check-import-cycles.mjs.
  const { modulePublicExtensionPointComponents: moduleExtensionPointComponents } =
    await import('@/lib/modules/extension-points.public')
  const registered = (moduleExtensionPointComponents[POINT] ?? {}) as Record<string, ShopProductTextProvider>
  if (Object.keys(registered).length === 0) return []

  const modules = await getInstalledManifests()

  const out: ShopProductTextProvider[] = []
  for (const mod of modules) {
    const manifest = mod.manifest as { extensionPoints?: Array<{ point: string; id: string }> } | null
    for (const entry of manifest?.extensionPoints ?? []) {
      if (entry.point !== POINT) continue
      const provider = registered[entry.id]
      if (typeof provider?.textFor === 'function' && typeof provider?.changedSince === 'function') out.push(provider)
    }
  }
  return out
}

async function collect(
  into: Map<string, string>,
  answer: Promise<Record<string, string>>,
): Promise<void> {
  for (const [id, text] of Object.entries(await answer)) {
    if (!text) continue
    const existing = into.get(id)
    into.set(id, existing ? `${existing} ${text}` : text)
  }
}

/** Codes per product id, every provider's contributions joined, SKUs and sale
 *  SKUs kept apart. A provider that throws contributes nothing rather than
 *  emptying the batch: a document indexed without its codes is a worse search,
 *  an indexing run that dies half way through is a broken one. */
export async function resolveShopProductCodes(
  productIds: string[],
): Promise<{ codes: Map<string, string>; saleCodes: Map<string, string> }> {
  const codes = new Map<string, string>()
  const saleCodes = new Map<string, string>()
  if (productIds.length === 0) return { codes, saleCodes }
  for (const provider of await providers()) {
    try {
      await collect(codes, provider.textFor(productIds))
    } catch {
      // See above.
    }
    if (typeof provider.saleTextFor !== 'function') continue
    try {
      await collect(saleCodes, provider.saleTextFor(productIds))
    } catch {
      // See above.
    }
  }
  return { codes, saleCodes }
}

/** Product ids a provider says have changed since the last completed run, for
 *  the incremental pass to pick up alongside shop's own `updated_at` diff. */
export async function resolveShopProductTextChanges(since: Date): Promise<string[]> {
  const out = new Set<string>()
  for (const provider of await providers()) {
    try {
      for (const id of await provider.changedSince(since)) out.add(id)
    } catch {
      // A provider that cannot answer leaves the run exactly as it was before
      // this point existed: shop's own changed rows, and nothing more.
    }
  }
  return [...out]
}
