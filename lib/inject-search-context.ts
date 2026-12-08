import type { PuckData } from './types'

// The 'searchResults' layout is one shared template rendered for every query -
// its blocks have no per-request q of their own. The /search page injects the
// request's query params into these block types' props right before rendering,
// mirroring gazette's inject-entry-context.ts.
const SEARCH_CONTEXT_BLOCKS = new Set(['SiteSearch', 'SiteSearchResults'])

export type SearchContext = {
  searchQuery: string
  searchPageNum: number
  searchSort: string
  searchSourcesParam: string
}

function injectBlocks(blocks: unknown[], ctx: SearchContext): void {
  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue
    const block = item as { type?: string; props?: Record<string, unknown> }
    if (block.type && SEARCH_CONTEXT_BLOCKS.has(block.type) && block.props) {
      block.props.searchQuery = ctx.searchQuery
      block.props.searchPageNum = ctx.searchPageNum
      block.props.searchSort = ctx.searchSort
      block.props.searchSourcesParam = ctx.searchSourcesParam
    }
    if (block.props) {
      for (const value of Object.values(block.props)) {
        if (Array.isArray(value)) injectBlocks(value, ctx)
      }
    }
  }
}

export function injectSearchContext(data: PuckData, ctx: SearchContext): PuckData {
  const cloned = JSON.parse(JSON.stringify(data)) as PuckData
  const content = Array.isArray(cloned.content) ? cloned.content : []
  const zoneBlocks = Object.values(cloned.zones ?? {}).flatMap((z) => (Array.isArray(z) ? z : []))
  injectBlocks([...content, ...zoneBlocks], ctx)
  return cloned
}

type Block = { type?: string; props?: Record<string, unknown> }

function blocksOf(data: PuckData): unknown[] {
  const content = Array.isArray(data.content) ? data.content : []
  const zoneBlocks = Object.values(data.zones ?? {}).flatMap((z) => (Array.isArray(z) ? z : []))
  return [...content, ...zoneBlocks]
}

function containsBlock(blocks: unknown[], type: string): boolean {
  for (const item of blocks) {
    if (!item || typeof item !== 'object') continue
    const block = item as Block
    if (block.type === type) return true
    if (block.props) {
      for (const value of Object.values(block.props)) {
        if (Array.isArray(value) && containsBlock(value, type)) return true
      }
    }
  }
  return false
}

// True when a layout (the site header, in practice) places a Search Box
// anywhere - top level, a zone, or nested inside a column or group block.
export function layoutHasSearchBox(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false
  return containsBlock(blocksOf(data as PuckData), 'SiteSearch')
}

function pruneBoxes(blocks: unknown[]): unknown[] {
  const kept: unknown[] = []
  for (const item of blocks) {
    if (item && typeof item === 'object') {
      const block = item as Block
      if (block.type === 'SiteSearch' && block.props?.withHeaderSearch !== 'show') continue
      if (block.props) {
        for (const [key, value] of Object.entries(block.props)) {
          if (Array.isArray(value)) block.props[key] = pruneBoxes(value)
        }
      }
    }
    kept.push(item)
  }
  return kept
}

// The header already offers a search field (and fills it with the query - see
// SearchBoxClient), so the results layout's own box would be the same field a
// second time, one above the other. Drops every Search Box in the results
// layout except those the owner set to 'Show both'. Mutates and returns `data`;
// call it on the clone injectSearchContext hands back.
export function dropDuplicateSearchBoxes(data: PuckData): PuckData {
  if (Array.isArray(data.content)) data.content = pruneBoxes(data.content)
  if (data.zones) {
    for (const [key, zone] of Object.entries(data.zones)) {
      if (Array.isArray(zone)) data.zones[key] = pruneBoxes(zone)
    }
  }
  return data
}
