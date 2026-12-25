// =============================================================================
//  PROVIDER RESULT CACHE
//  services/imageSearch/providerResultCache.ts
//
//  Design Decisions:
//  - In-memory, per-process cache of external provider results, so repeated
//    searches do not spend provider quota (Openverse anonymous: 10 searches/day).
//  - Empty results are NOT cached: providers return [] on errors and rate limits,
//    so caching them would hide a provider for the whole TTL.
//  - Bounded size with least-recently-used eviction.
// =============================================================================

import type { ImageSearchResult } from "./imageSearchProvider.interface";

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 500;

export class ProviderResultCache {
  private entries = new Map<string, { results: ImageSearchResult[]; expiresAt: number }>();

  constructor(
    private readonly ttlMs = DEFAULT_TTL_MS,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES
  ) {}

  async getOrFetch(
    key: string,
    fetchResults: () => Promise<ImageSearchResult[]>
  ): Promise<ImageSearchResult[]> {
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      if (hit.expiresAt > Date.now()) {
        this.entries.set(key, hit); // re-insert as most recently used
        return [...hit.results];
      }
    }

    const results = await fetchResults();
    if (Array.isArray(results) && results.length > 0) {
      this.entries.delete(key);
      this.entries.set(key, { results: [...results], expiresAt: Date.now() + this.ttlMs });
      if (this.entries.size > this.maxEntries) {
        this.entries.delete(this.entries.keys().next().value as string);
      }
    }
    return results;
  }
}
