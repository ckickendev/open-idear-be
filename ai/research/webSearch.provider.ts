// =============================================================================
//  WEB SEARCH PROVIDER ABSTRACTION (Sprint 4 WP6.1)
//  ai/research/webSearch.provider.ts
//
//  Design Decisions:
//  - Provider-neutral `WebSearchProvider` interface; never hardcoded into
//    ResearchAgent.
//  - Validates every returned URL via `validateCandidateUrl` and deduplicates
//    by normalized canonical URL (stripping tracking query params & fragments).
//  - Enforces bounded result limits, timeouts, and at most 1 transient retry.
//  - When no external search API key is configured, `UnconfiguredWebSearchProvider`
//    returns a clean `PROVIDER_UNAVAILABLE` error — NEVER fabricates results or
//    falls back to LLM-invented URLs.
// =============================================================================

import axios from "axios";
import { validateCandidateUrl } from "./safeWebFetcher";

export const MAX_SEARCH_RESULTS = 10;
export const DEFAULT_SEARCH_TIMEOUT_MS = 8_000;
export const MAX_SEARCH_ATTEMPTS = 2;

export type WebSearchErrorCode =
  | "PROVIDER_UNAVAILABLE"
  | "INVALID_QUERY"
  | "TIMEOUT"
  | "RATE_LIMITED"
  | "CANCELLED"
  | "PROVIDER_ERROR";

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: WebSearchErrorCode, message: string, opts: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = "WebSearchError";
    this.code = code;
    this.status = opts.status ?? (code === "PROVIDER_UNAVAILABLE" ? 503 : 502);
    this.retryable = opts.retryable ?? (code === "TIMEOUT" || code === "RATE_LIMITED");
  }
}

export interface WebSearchResultItem {
  readonly url: string;
  readonly canonicalUrl: string;
  readonly title: string;
  readonly snippet: string;
  readonly domain: string;
  readonly publisher: string;
  readonly publishedAt?: string;
}

export interface WebSearchRequest {
  readonly query: string;
  readonly maxResults?: number;
  readonly locale?: "en" | "vi";
  readonly signal?: AbortSignal;
}

export interface WebSearchResponse {
  readonly providerId: string;
  readonly query: string;
  readonly results: WebSearchResultItem[];
  readonly retrievedAt: string;
}

export interface WebSearchProvider {
  readonly id: string;
  isConfigured(): boolean;
  search(request: WebSearchRequest): Promise<WebSearchResponse>;
}

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "mc_cid",
  "mc_eid",
  "ref",
]);

/**
 * Normalizes a validated HTTP(S) URL for deterministic deduplication.
 */
export function normalizeCanonicalUrl(rawUrl: string): string {
  const parsed = validateCandidateUrl(rawUrl);
  parsed.hash = "";
  const kept = new URLSearchParams();
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!TRACKING_PARAMS.has(k.toLowerCase())) {
      kept.append(k, v);
    }
  }
  kept.sort();
  parsed.search = kept.toString();
  const normalized = parsed.toString();
  return normalized.endsWith("/") && parsed.pathname !== "/"
    ? normalized.slice(0, -1)
    : normalized;
}

/**
 * Validates, normalizes, and deduplicates raw search results from any provider.
 * Drops malformed or SSRF-prohibited URLs cleanly rather than letting them
 * enter the fetch stage.
 */
export function normalizeSearchResults(
  rawItems: Array<{
    url?: unknown;
    title?: unknown;
    snippet?: unknown;
    publisher?: unknown;
    publishedAt?: unknown;
  }>,
  maxResults: number = MAX_SEARCH_RESULTS
): WebSearchResultItem[] {
  const cap = Math.min(Math.max(Math.floor(maxResults || 5), 1), MAX_SEARCH_RESULTS);
  const seen = new Set<string>();
  const normalized: WebSearchResultItem[] = [];

  for (const item of rawItems || []) {
    if (normalized.length >= cap) break;
    if (!item || typeof item.url !== "string") continue;

    let canonicalUrl: string;
    let parsed: URL;
    try {
      parsed = validateCandidateUrl(item.url);
      canonicalUrl = normalizeCanonicalUrl(item.url);
    } catch {
      continue; // Skip invalid or SSRF-prohibited candidate URLs
    }

    if (seen.has(canonicalUrl)) continue;
    seen.add(canonicalUrl);

    const domain = parsed.hostname.replace(/^www\./i, "");
    const title =
      typeof item.title === "string" && item.title.trim()
        ? item.title.trim().slice(0, 200)
        : domain;
    const snippet =
      typeof item.snippet === "string" ? item.snippet.trim().slice(0, 600) : "";
    const publisher =
      typeof item.publisher === "string" && item.publisher.trim()
        ? item.publisher.trim().slice(0, 120)
        : domain;

    let publishedAt: string | undefined;
    if (typeof item.publishedAt === "string" && item.publishedAt.trim()) {
      const d = new Date(item.publishedAt);
      if (!Number.isNaN(d.getTime())) {
        publishedAt = d.toISOString();
      }
    }

    normalized.push({
      url: parsed.toString(),
      canonicalUrl,
      title,
      snippet,
      domain,
      publisher,
      ...(publishedAt ? { publishedAt } : {}),
    });
  }

  return normalized;
}

/**
 * Default safe fallback when no external search provider API key is configured.
 * Explicitly fails with PROVIDER_UNAVAILABLE and NEVER fabricates results.
 */
export class UnconfiguredWebSearchProvider implements WebSearchProvider {
  readonly id = "unconfigured";

  isConfigured(): boolean {
    return false;
  }

  async search(_request: WebSearchRequest): Promise<WebSearchResponse> {
    throw new WebSearchError(
      "PROVIDER_UNAVAILABLE",
      "No external web search provider is configured (set TAVILY_API_KEY or register a WebSearchProvider).",
      { status: 503, retryable: false }
    );
  }
}

/**
 * Optional Tavily HTTP search provider (active only when `apiKey` is supplied).
 * Uses bounded timeout and at most 1 retry on transient 5xx/timeout errors.
 */
export class TavilyWebSearchProvider implements WebSearchProvider {
  readonly id = "tavily";
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly httpPost: typeof axios.post;

  constructor(opts: {
    apiKey?: string;
    timeoutMs?: number;
    httpPost?: typeof axios.post;
  } = {}) {
    this.apiKey = (opts.apiKey ?? process.env.TAVILY_API_KEY ?? "").trim();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
    this.httpPost = opts.httpPost ?? axios.post.bind(axios);
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async search(request: WebSearchRequest): Promise<WebSearchResponse> {
    if (!this.isConfigured()) {
      throw new WebSearchError(
        "PROVIDER_UNAVAILABLE",
        "Tavily web search provider is not configured.",
        { status: 503, retryable: false }
      );
    }

    const cleanQuery = (request.query || "").trim();
    if (!cleanQuery || cleanQuery.length > 400) {
      throw new WebSearchError("INVALID_QUERY", "Search query must be 1..400 characters.", {
        status: 400,
        retryable: false,
      });
    }

    const maxResults = Math.min(Math.max(request.maxResults ?? 6, 1), MAX_SEARCH_RESULTS);
    let lastErr: unknown;

    for (let attempt = 1; attempt <= MAX_SEARCH_ATTEMPTS; attempt++) {
      if (request.signal?.aborted) {
        throw new WebSearchError("CANCELLED", "Web search cancelled by AbortSignal.", {
          status: 499,
          retryable: false,
        });
      }

      try {
        const res = await this.httpPost(
          "https://api.tavily.com/search",
          {
            api_key: this.apiKey,
            query: cleanQuery,
            max_results: maxResults,
            search_depth: "basic",
            include_answer: false,
            include_raw_content: false,
          },
          {
            timeout: this.timeoutMs,
            ...(request.signal ? { signal: request.signal } : {}),
          }
        );

        const rawResults = Array.isArray(res?.data?.results) ? res.data.results : [];
        const results = normalizeSearchResults(
          rawResults.map((r: any) => ({
            url: r?.url,
            title: r?.title,
            snippet: r?.content,
            publishedAt: r?.published_date,
          })),
          maxResults
        );

        return {
          providerId: this.id,
          query: cleanQuery,
          results,
          retrievedAt: new Date().toISOString(),
        };
      } catch (err: any) {
        lastErr = err;
        if (request.signal?.aborted || err?.name === "CanceledError" || err?.code === "ERR_CANCELED") {
          throw new WebSearchError("CANCELLED", "Web search cancelled by AbortSignal.", {
            status: 499,
            retryable: false,
          });
        }
        const status = err?.response?.status;
        if (status === 429) {
          throw new WebSearchError("RATE_LIMITED", "Web search provider rate limit reached.", {
            status: 429,
            retryable: true,
          });
        }
        const isTimeout = err?.code === "ECONNABORTED" || /timeout/i.test(err?.message || "");
        const isTransient5xx = typeof status === "number" && status >= 500;
        if ((isTimeout || isTransient5xx) && attempt < MAX_SEARCH_ATTEMPTS) {
          continue;
        }
        if (isTimeout) {
          throw new WebSearchError("TIMEOUT", `Web search timed out after ${this.timeoutMs}ms.`, {
            status: 504,
            retryable: true,
          });
        }
        throw new WebSearchError(
          "PROVIDER_ERROR",
          "External web search provider failed.",
          { status: typeof status === "number" ? status : 502, retryable: isTransient5xx }
        );
      }
    }

    throw new WebSearchError(
      "PROVIDER_ERROR",
      `External web search exhausted retries: ${(lastErr as any)?.message || "unknown"}`,
      { status: 502, retryable: false }
    );
  }
}

export class WebSearchProviderRegistry {
  private provider: WebSearchProvider;

  constructor(initialProvider?: WebSearchProvider) {
    if (initialProvider) {
      this.provider = initialProvider;
    } else {
      const tavily = new TavilyWebSearchProvider();
      this.provider = tavily.isConfigured() ? tavily : new UnconfiguredWebSearchProvider();
    }
  }

  public register(provider: WebSearchProvider): void {
    this.provider = provider;
  }

  public getDefault(): WebSearchProvider {
    return this.provider;
  }
}

export const webSearchProviderRegistry = new WebSearchProviderRegistry();
