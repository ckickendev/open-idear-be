// =============================================================================
//  PIXABAY IMAGE & ILLUSTRATION SEARCH PROVIDER (SPRINT 2)
//  services/imageSearch/pixabay.provider.ts
//
//  Design Decisions:
//  - Uses official Pixabay API (https://pixabay.com/api/).
//  - Requires PIXABAY_API_KEY env var; gracefully returns [] when absent.
//  - Supports `image_type=illustration` / `vector` / `photo` — uniquely valuable
//    for conceptual/illustration sections where Unsplash/Pexels only offer photos.
//  - License: Pixabay Content License (free for commercial & editorial use).
// =============================================================================

import type {
  ImageSearchProvider,
  ImageSearchOptions,
  ImageSearchResult,
  ImageOrientation,
} from "./imageSearchProvider.interface";

const PIXABAY_API_BASE = "https://pixabay.com/api/";

interface PixabayHit {
  id: number;
  pageURL: string;
  type: string;
  tags: string;
  previewURL: string;
  webformatURL: string;
  largeImageURL?: string;
  imageWidth?: number;
  imageHeight?: number;
  webformatWidth?: number;
  webformatHeight?: number;
  user: string;
}

interface PixabayResponse {
  totalHits?: number;
  hits?: PixabayHit[];
}

export class PixabayProvider implements ImageSearchProvider {
  readonly name = "pixabay";

  async searchImages(input: {
    query: string;
    page?: number | undefined;
    limit?: number | undefined;
    orientation?: ImageOrientation | undefined;
    userId?: string | undefined;
    visualType?: string | undefined;
  }): Promise<ImageSearchResult[]> {
    const apiKey = process.env.PIXABAY_API_KEY;
    if (!apiKey) return [];

    const cleanQ = (input.query || "").trim();
    if (!cleanQ) return [];

    const safeLimit = Math.min(20, Math.max(3, Number(input.limit) || 8));
    const safePage = Math.max(1, Number(input.page) || 1);
    const orientation =
      input.orientation === "portrait"
        ? "vertical"
        : input.orientation === "landscape"
          ? "horizontal"
          : "all";
    const vt = (input.visualType || "").toLowerCase();
    const imageType =
      vt === "illustration" || vt === "diagram" ? "illustration" : vt === "photo" ? "photo" : "all";

    const params = new URLSearchParams({
      key: apiKey,
      q: cleanQ.slice(0, 100),
      per_page: String(safeLimit),
      page: String(safePage),
      orientation,
      image_type: imageType,
      safesearch: "true",
      editors_choice: "false",
    });

    try {
      const resp = await fetch(`${PIXABAY_API_BASE}?${params.toString()}`, {
        signal: AbortSignal.timeout(7000),
      });

      if (!resp.ok) {
        console.warn(`[PixabayProvider] API responded ${resp.status}`);
        return [];
      }

      const data = (await resp.json()) as PixabayResponse;
      if (!data || !Array.isArray(data.hits)) return [];

      return data.hits.map((hit): ImageSearchResult => {
        const fullUrl = hit.largeImageURL || hit.webformatURL;
        const tags = (hit.tags || "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);

        return {
          id: `pixabay_${hit.id}`,
          provider: "pixabay",
          sourceProvider: "pixabay",
          imageUrl: fullUrl,
          url: fullUrl,
          thumbnailUrl: hit.webformatURL || hit.previewURL,
          width: hit.imageWidth || hit.webformatWidth || 1280,
          height: hit.imageHeight || hit.webformatHeight || 720,
          title: tags.length > 0 ? tags.slice(0, 4).join(", ") : cleanQ,
          alt: tags.length > 0 ? `${tags.slice(0, 5).join(", ")}${hit.type === "photo" ? "" : " illustration"}` : cleanQ,
          source: "stock",
          author: hit.user || "Pixabay Contributor",
          license: "pixabay",
          attributionUrl: hit.pageURL,
          sourceUrl: hit.pageURL,
          usageRestrictions: [
            "Free for commercial and editorial use (Pixabay Content License)",
            "Attribution not required but appreciated",
          ],
          tags,
        };
      });
    } catch (err: any) {
      console.warn("[PixabayProvider] search failed:", err?.message);
      return [];
    }
  }

  async search(options: ImageSearchOptions): Promise<ImageSearchResult[]> {
    return this.searchImages({
      ...options,
      ...(options.context?.visualType ? { visualType: options.context.visualType } : {}),
    });
  }
}

export const pixabayProvider = new PixabayProvider();
