// =============================================================================
//  OPENVERSE IMAGE SEARCH PROVIDER (WordPress / Creative Commons)
//  services/imageSearch/openverse.provider.ts
//
//  Design Decisions:
//  - Queries the public Openverse REST API (800M+ Creative Commons images from
//    Wikimedia, Flickr CC, Rawpixel, WordPress Photo Directory, etc.).
//  - Zero API key required for anonymous tier (optional OPENVERSE_API_TOKEN
//    supported for higher rate limits).
//  - Filters to commercial-safe licenses and landscape aspect ratio by default.
//  - Returns fast CDN thumbnails + full attribution & license metadata.
// =============================================================================

import type {
  ImageSearchProvider,
  ImageSearchOptions,
  ImageSearchResult,
  ImageOrientation,
} from "./imageSearchProvider.interface";

const OPENVERSE_API_BASE = "https://api.openverse.org/v1/images/";

interface OpenverseItem {
  id: string;
  title?: string;
  url: string;
  thumbnail?: string;
  foreign_landing_url?: string;
  creator?: string;
  license?: string;
  license_version?: string;
  source?: string;
  width?: number;
  height?: number;
  tags?: Array<{ name?: string }>;
}

interface OpenverseResponse {
  results?: OpenverseItem[];
}

function mapOrientationToAspectRatio(orientation?: ImageOrientation): string {
  if (orientation === "portrait") return "tall";
  if (orientation === "square") return "square";
  return "wide";
}

export class OpenverseProvider implements ImageSearchProvider {
  readonly name = "openverse";

  async searchImages(input: {
    query: string;
    page?: number;
    limit?: number;
    orientation?: ImageOrientation;
    userId?: string;
  }): Promise<ImageSearchResult[]> {
    const cleanQ = (input.query || "").trim();
    if (!cleanQ) return [];

    const safeLimit = Math.min(20, Math.max(1, Number(input.limit) || 8));
    const safePage = Math.max(1, Number(input.page) || 1);
    const aspectRatio = mapOrientationToAspectRatio(input.orientation);

    const params = new URLSearchParams({
      q: cleanQ,
      page_size: String(safeLimit),
      page: String(safePage),
      license_type: "commercial",
      aspect_ratio: aspectRatio,
      mature: "false",
    });

    const headers: Record<string, string> = {
      "User-Agent": "OpenIdearApp/1.0 (https://openidear.xyz; contact@openidear.xyz)",
      Accept: "application/json",
    };
    if (process.env.OPENVERSE_API_TOKEN) {
      headers.Authorization = `Bearer ${process.env.OPENVERSE_API_TOKEN}`;
    }

    try {
      const resp = await fetch(`${OPENVERSE_API_BASE}?${params.toString()}`, {
        headers,
        signal: AbortSignal.timeout(7000),
      });

      if (!resp.ok) {
        console.warn(`[OpenverseProvider] API responded ${resp.status}`);
        return [];
      }

      const data = (await resp.json()) as OpenverseResponse;
      if (!data || !Array.isArray(data.results)) return [];

      const results: ImageSearchResult[] = [];
      for (const item of data.results) {
        if (!item.url || !item.url.startsWith("http")) continue;
        // Skip tiny thumbnails / icons
        if (item.width && item.width < 320) continue;
        if (item.height && item.height < 200) continue;

        const licenseStr = item.license
          ? `CC ${item.license.toUpperCase()}${item.license_version ? ` ${item.license_version}` : ""}`
          : "Creative Commons";
        const tags = Array.isArray(item.tags)
          ? item.tags.map((t) => t?.name).filter((n): n is string => Boolean(n)).slice(0, 8)
          : [];

        results.push({
          id: `openverse_${item.id}`,
          provider: "openverse",
          sourceProvider: item.source ? `openverse:${item.source}` : "openverse",
          imageUrl: item.url,
          url: item.url,
          thumbnailUrl: item.thumbnail || item.url,
          width: item.width || 1200,
          height: item.height || 800,
          title: item.title || cleanQ,
          alt: item.title || cleanQ,
          source: "stock",
          author: item.creator || "Openverse Contributor",
          license: licenseStr,
          attributionUrl: item.foreign_landing_url || item.url,
          sourceUrl: item.foreign_landing_url || item.url,
          usageRestrictions: [
            `Creative Commons (${licenseStr}) — commercial use permitted`,
            "Attribution required based on license",
          ],
          tags: tags.length > 0 ? tags : [cleanQ, "openverse"],
        });

        if (results.length >= safeLimit) break;
      }

      return results;
    } catch (err: any) {
      console.warn("[OpenverseProvider] search failed:", err?.message);
      return [];
    }
  }

  async search(options: ImageSearchOptions): Promise<ImageSearchResult[]> {
    return this.searchImages(options);
  }
}

export const openverseProvider = new OpenverseProvider();
