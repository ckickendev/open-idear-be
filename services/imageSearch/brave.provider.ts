// =============================================================================
//  BRAVE WEB IMAGE SEARCH PROVIDER (SPRINT 2 — OPTIONAL EDITORIAL PRODUCT SHOTS)
//  services/imageSearch/brave.provider.ts
//
//  Design Decisions:
//  - Uses Brave Search Image API (https://api.search.brave.com/res/v1/images/search).
//  - Requires BRAVE_SEARCH_API_KEY env var; gracefully returns [] when absent.
//  - Ideal for current-year hardware/software product photos & UI screenshots
//    that stock/CC libraries do not yet carry.
//  - Explicitly tags results with `license: "editorial-verify"` so authors see
//    a rights-verification badge before publishing.
// =============================================================================

import type {
  ImageSearchProvider,
  ImageSearchOptions,
  ImageSearchResult,
  ImageOrientation,
} from "./imageSearchProvider.interface";

const BRAVE_IMAGE_SEARCH_URL = "https://api.search.brave.com/res/v1/images/search";

interface BraveImageResult {
  title?: string;
  url?: string;
  source?: string;
  properties?: {
    url?: string;
    width?: number;
    height?: number;
  };
  thumbnail?: {
    src?: string;
  };
}

interface BraveImageResponse {
  results?: BraveImageResult[];
}

export class BraveImageProvider implements ImageSearchProvider {
  readonly name = "brave";

  async searchImages(input: {
    query: string;
    page?: number | undefined;
    limit?: number | undefined;
    orientation?: ImageOrientation | undefined;
    userId?: string | undefined;
  }): Promise<ImageSearchResult[]> {
    const apiKey = process.env.BRAVE_SEARCH_API_KEY;
    if (!apiKey) return [];

    const cleanQ = (input.query || "").trim();
    if (!cleanQ) return [];

    const safeLimit = Math.min(15, Math.max(1, Number(input.limit) || 6));

    const params = new URLSearchParams({
      q: cleanQ,
      count: String(safeLimit),
      safesearch: "strict",
    });

    try {
      const resp = await fetch(`${BRAVE_IMAGE_SEARCH_URL}?${params.toString()}`, {
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey,
        },
        signal: AbortSignal.timeout(7000),
      });

      if (!resp.ok) {
        console.warn(`[BraveImageProvider] API responded ${resp.status}`);
        return [];
      }

      const data = (await resp.json()) as BraveImageResponse;
      if (!data || !Array.isArray(data.results)) return [];

      const results: ImageSearchResult[] = [];
      for (let i = 0; i < data.results.length; i++) {
        const item = data.results[i];
        const thumbUrl = item.thumbnail?.src;
        const fullUrl = item.properties?.url || thumbUrl;
        if (!fullUrl || !fullUrl.startsWith("http")) continue;

        const w = item.properties?.width || 1200;
        const h = item.properties?.height || 675;
        if (w < 320 || h < 200) continue;

        results.push({
          id: `brave_${Date.now().toString(36)}_${i}`,
          provider: "brave",
          sourceProvider: "brave",
          imageUrl: thumbUrl || fullUrl,
          url: thumbUrl || fullUrl,
          thumbnailUrl: thumbUrl || fullUrl,
          width: w,
          height: h,
          title: item.title || cleanQ,
          alt: item.title || cleanQ,
          source: "stock",
          author: item.source || "Web Source",
          license: "editorial-verify",
          attributionUrl: item.url || fullUrl,
          sourceUrl: item.url || fullUrl,
          usageRestrictions: [
            "Editorial web image — verify copyright & usage rights before commercial publication",
            "Always preserve source attribution link",
          ],
          tags: [cleanQ, "editorial"],
        });

        if (results.length >= safeLimit) break;
      }

      return results;
    } catch (err: any) {
      console.warn("[BraveImageProvider] search failed:", err?.message);
      return [];
    }
  }

  async search(options: ImageSearchOptions): Promise<ImageSearchResult[]> {
    return this.searchImages(options);
  }
}

export const braveProvider = new BraveImageProvider();
