// =============================================================================
//  SSRF-HARDENED SAFE WEB FETCHER (Sprint 4 WP6.1)
//  ai/research/safeWebFetcher.ts
//
//  Security Controls:
//  - Strict http/https URL validation; rejects credentials & internal hostnames.
//  - Resolves all DNS A/AAAA records and rejects if ANY IP is non-public
//    (blocks IPv4/IPv6 loopback, RFC1918, ULA, link-local, cloud metadata,
//    CGNAT, multicast, reserved, and IPv4-mapped IPv6 representations).
//  - Connection-level IP pinning via custom http.Agent / https.Agent `lookup`
//    preserving Host header and TLS SNI (`servername`) to defeat DNS rebinding.
//  - Manual redirect loop (max 3 hops) with loop detection and full URL+DNS+IP
//    re-validation on every hop.
//  - Streaming 1 MB byte cap, connection & total timeouts, AbortSignal,
//    Content-Type allowlist, and bounded concurrent fetch semaphore.
//  - Untrusted HTML extraction via existing `sanitize-html` (zero JS execution).
// =============================================================================

import dns from "dns";
import http from "http";
import https from "https";
import net from "net";
const sanitizeHtmlLib: (html: string, opts?: Record<string, unknown>) => string = require("sanitize-html");

export const MAX_REDIRECT_HOPS = 3;
export const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MB
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_CONCURRENT_FETCHES = 4;
export const MAX_EXTRACTED_TEXT_CHARS = 8_000;

export type SafeFetchErrorCode =
  | "INVALID_URL"
  | "UNSUPPORTED_PROTOCOL"
  | "CREDENTIALS_NOT_ALLOWED"
  | "PROHIBITED_HOST"
  | "PROHIBITED_IP"
  | "DNS_RESOLUTION_FAILED"
  | "REDIRECT_LIMIT_EXCEEDED"
  | "REDIRECT_LOOP"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "UNSUPPORTED_CONTENT_ENCODING"
  | "RESPONSE_TOO_LARGE"
  | "TIMEOUT"
  | "CANCELLED"
  | "HTTP_ERROR"
  | "NETWORK_ERROR";

export class SafeWebFetchError extends Error {
  readonly code: SafeFetchErrorCode;
  readonly status?: number;
  readonly url?: string;

  constructor(code: SafeFetchErrorCode, message: string, opts: { status?: number; url?: string } = {}) {
    super(message);
    this.name = "SafeWebFetchError";
    this.code = code;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.url !== undefined) this.url = opts.url;
  }
}

export interface DnsAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddress[]>;

export interface RawHttpResponse {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

export type RawHttpRequestFn = (params: {
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  /** Optional explicit CA bundle (never disables rejectUnauthorized) */
  ca?: string | Buffer | Array<string | Buffer>;
}) => Promise<RawHttpResponse>;

export interface ExtractedWebPage {
  readonly url: string;
  readonly finalUrl: string;
  readonly canonicalUrl: string;
  readonly domain: string;
  readonly publisher: string;
  readonly title: string;
  readonly publishedAt?: string;
  readonly retrievedAt: string;
  readonly contentType: string;
  readonly extractedText: string;
  readonly byteLength: number;
}

const PROHIBITED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

const PROHIBITED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
];

const ALLOWED_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/plain",
];

// ─── IP Address Parsing & Public-Only Verification ───────────────────────────

function parseIPv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith("0")) return null; // reject octal ambiguity
    const octet = Number(p);
    if (octet < 0 || octet > 255) return null;
    num = (num << 8) | octet;
  }
  return num >>> 0;
}

function inIPv4Cidr(ipNum: number, baseIp: string, prefixLen: number): boolean {
  const base = parseIPv4ToUint32(baseIp);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (base & mask);
}

export function isProhibitedIPv4(ip: string): boolean {
  const num = parseIPv4ToUint32(ip);
  if (num === null) return true;
  return (
    inIPv4Cidr(num, "0.0.0.0", 8) ||        // "This network"
    inIPv4Cidr(num, "10.0.0.0", 8) ||       // RFC1918
    inIPv4Cidr(num, "100.64.0.0", 10) ||    // CGNAT (RFC6598)
    inIPv4Cidr(num, "127.0.0.0", 8) ||      // Loopback
    inIPv4Cidr(num, "169.254.0.0", 16) ||   // Link-local & Cloud metadata (169.254.169.254)
    inIPv4Cidr(num, "172.16.0.0", 12) ||    // RFC1918
    inIPv4Cidr(num, "192.0.0.0", 24) ||     // IETF protocol assignments
    inIPv4Cidr(num, "192.0.2.0", 24) ||     // TEST-NET-1
    inIPv4Cidr(num, "192.88.99.0", 24) ||   // 6to4 Relay Anycast
    inIPv4Cidr(num, "192.168.0.0", 16) ||   // RFC1918
    inIPv4Cidr(num, "198.18.0.0", 15) ||    // Benchmarking
    inIPv4Cidr(num, "198.51.100.0", 24) ||  // TEST-NET-2
    inIPv4Cidr(num, "203.0.113.0", 24) ||   // TEST-NET-3
    inIPv4Cidr(num, "224.0.0.0", 4) ||      // Multicast
    inIPv4Cidr(num, "240.0.0.0", 4)         // Reserved & Broadcast 255.255.255.255
  );
}

function expandIPv6ToHextets(rawIp: string): number[] | null {
  // Strip zone index (e.g. %eth0)
  const ip = rawIp.split("%")[0].toLowerCase();
  if (!net.isIPv6(ip)) return null;

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1)
  let normalized = ip;
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4Part = ip.slice(lastColon + 1);
    const v4Num = parseIPv4ToUint32(v4Part);
    if (v4Num === null) return null;
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    normalized = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const fullParts = [...left, ...Array(missing).fill("0"), ...right];
  if (fullParts.length !== 8) return null;

  const hextets: number[] = [];
  for (const part of fullParts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

export function isProhibitedIPv6(ip: string): boolean {
  const h = expandIPv6ToHextets(ip);
  if (!h) return true;

  const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  // ::/128 (unspecified) & ::1/128 (loopback)
  if (allZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or NAT64 64:ff9b::/96
  const isV4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
  const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  if (isV4Mapped || allZeroPrefix6 || isNat64) {
    const embeddedV4 = `${(h[6] >>> 8) & 0xff}.${h[6] & 0xff}.${(h[7] >>> 8) & 0xff}.${h[7] & 0xff}`;
    return isProhibitedIPv4(embeddedV4);
  }

  // Unique local fc00::/7 (fc00..fdff)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 (fe80..febf)
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true;
  // Discard 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;

  return false;
}

export function isProhibitedIp(ip: string): boolean {
  const trimmed = (ip || "").trim();
  if (net.isIPv4(trimmed)) return isProhibitedIPv4(trimmed);
  if (net.isIPv6(trimmed)) return isProhibitedIPv6(trimmed);
  return true; // Unrecognized IP format fails closed
}

export function validateCandidateUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 2048) {
    throw new SafeWebFetchError("INVALID_URL", "URL must be a non-empty string within 2048 chars.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SafeWebFetchError("INVALID_URL", "Malformed URL syntax.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SafeWebFetchError(
      "UNSUPPORTED_PROTOCOL",
      `Unsupported URL protocol "${parsed.protocol}". Only http and https are allowed.`,
      { url: rawUrl }
    );
  }

  if (parsed.username || parsed.password) {
    throw new SafeWebFetchError(
      "CREDENTIALS_NOT_ALLOWED",
      "Credentials embedded in URLs are not permitted.",
      { url: rawUrl }
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!unbracketed) {
    throw new SafeWebFetchError("INVALID_URL", "URL hostname is empty.", { url: rawUrl });
  }

  if (
    PROHIBITED_HOSTNAMES.has(unbracketed) ||
    PROHIBITED_HOSTNAME_SUFFIXES.some((suffix) => unbracketed.endsWith(suffix))
  ) {
    throw new SafeWebFetchError(
      "PROHIBITED_HOST",
      `Access to internal/local hostname "${unbracketed}" is prohibited.`,
      { url: rawUrl }
    );
  }

  if (net.isIP(unbracketed) && isProhibitedIp(unbracketed)) {
    throw new SafeWebFetchError(
      "PROHIBITED_IP",
      `Access to prohibited IP address "${unbracketed}" is blocked.`,
      { url: rawUrl }
    );
  }

  return parsed;
}

// ─── Default Node.js Pinned-IP Transport ─────────────────────────────────────

async function defaultDnsLookup(hostname: string): Promise<DnsAddress[]> {
  const unbracketed = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (net.isIP(unbracketed)) {
    const fam = net.isIPv6(unbracketed) ? 6 : 4;
    return [{ address: unbracketed, family: fam }];
  }
  const records = await dns.promises.lookup(unbracketed, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

/**
 * Builds a Node.js-compatible DNS `lookup` callback pinned strictly to a
 * pre-validated IP address. Supports `(host, cb)`, `(host, opts, cb)`, and
 * Node 20+ `autoSelectFamily` (`opts.all === true`). Never invokes DNS again.
 */
export function createPinnedLookup(pinnedIp: string, family: 4 | 6) {
  const validIp =
    (family === 4 && net.isIPv4(pinnedIp)) || (family === 6 && net.isIPv6(pinnedIp));

  return function pinnedLookup(
    _host: string,
    optsOrCb: unknown,
    maybeCb?: unknown
  ): void {
    const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as
      | ((err: NodeJS.ErrnoException | null, address?: any, fam?: number) => void)
      | undefined;
    if (typeof cb !== "function") {
      return;
    }

    if (!validIp) {
      const err = new Error(`Invalid pinned IP address "${pinnedIp}" for family IPv${family}.`) as NodeJS.ErrnoException;
      err.code = "ERR_INVALID_IP_ADDRESS";
      process.nextTick(() => cb(err));
      return;
    }

    const opts = typeof optsOrCb === "object" && optsOrCb !== null ? (optsOrCb as { all?: boolean }) : {};
    if (opts.all === true) {
      process.nextTick(() => cb(null, [{ address: pinnedIp, family }]));
    } else {
      process.nextTick(() => cb(null, pinnedIp, family));
    }
  };
}

export async function defaultPinnedHttpRequest(params: {
  url: URL;
  pinnedIp: string;
  family: 4 | 6;
  connectTimeoutMs: number;
  totalTimeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  ca?: string | Buffer | Array<string | Buffer>;
}): Promise<RawHttpResponse> {
  const { url, pinnedIp, family, connectTimeoutMs, totalTimeoutMs, maxBytes, signal, ca } = params;
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;

  if (!((family === 4 && net.isIPv4(pinnedIp)) || (family === 6 && net.isIPv6(pinnedIp)))) {
    throw new SafeWebFetchError("PROHIBITED_IP", `Invalid pinned IP address "${pinnedIp}".`, {
      url: url.toString(),
    });
  }

  // Pin the socket lookup strictly to the already-validated IP (prevents DNS rebinding)
  const pinnedLookup = createPinnedLookup(pinnedIp, family);

  const agent = isHttps
    ? new https.Agent({
        keepAlive: false,
        lookup: pinnedLookup as any,
        rejectUnauthorized: true,
        ...(ca !== undefined ? { ca } : {}),
      })
    : new http.Agent({
        keepAlive: false,
        lookup: pinnedLookup as any,
      });

  return new Promise<RawHttpResponse>((resolve, reject) => {
    if (signal?.aborted) {
      agent.destroy();
      return reject(new SafeWebFetchError("CANCELLED", "Request cancelled before connect."));
    }

    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    const finish = (err?: Error, value?: RawHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      clearTimeout(connectTimer);
      signal?.removeEventListener("abort", onAbort);
      if (err && activeRes && !activeRes.destroyed) {
        activeRes.destroy();
      }
      agent.destroy();
      if (err) reject(err);
      else resolve(value!);
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        agent,
        ...(isHttps
          ? {
              servername: url.hostname,
              rejectUnauthorized: true,
              ...(ca !== undefined ? { ca } : {}),
            }
          : {}),
        headers: {
          Host: url.host,
          "User-Agent": "OpenIdearResearchBot/1.0 (+https://openidear.com)",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
          "Accept-Encoding": "identity",
        },
      },
      (res) => {
        activeRes = res;
        clearTimeout(connectTimer);
        const statusCode = res.statusCode ?? 0;
        const headers = res.headers as Record<string, string | string[] | undefined>;

        // Short-circuit 3xx redirects on headers without buffering redirect body
        if (statusCode >= 300 && statusCode < 400) {
          res.resume();
          req.destroy();
          finish(undefined, {
            statusCode,
            headers,
            body: Buffer.alloc(0),
          });
          return;
        }

        // Enforce Accept-Encoding: identity — reject unexpected compressed encodings
        const rawEnc = headers["content-encoding"] ?? headers["Content-Encoding"];
        const encHeader = (Array.isArray(rawEnc) ? rawEnc[0] : rawEnc || "").trim().toLowerCase();
        if (encHeader && encHeader !== "identity") {
          res.destroy();
          req.destroy();
          finish(
            new SafeWebFetchError(
              "UNSUPPORTED_CONTENT_ENCODING",
              `Unsupported Content-Encoding "${encHeader}". Only uncompressed identity responses are accepted.`,
              { status: statusCode, url: url.toString() }
            )
          );
          return;
        }

        const chunks: Buffer[] = [];
        let receivedBytes = 0;

        res.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedBytes += buf.length;
          if (receivedBytes > maxBytes) {
            res.destroy();
            req.destroy();
            finish(
              new SafeWebFetchError(
                "RESPONSE_TOO_LARGE",
                `Response exceeded maximum allowed size (${maxBytes} bytes).`,
                { url: url.toString() }
              )
            );
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          finish(undefined, {
            statusCode,
            headers,
            body: Buffer.concat(chunks),
          });
        });

        res.on("error", (err) => {
          finish(new SafeWebFetchError("NETWORK_ERROR", `Response stream error: ${err.message}`, { url: url.toString() }));
        });
      }
    );

    const onAbort = () => {
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      req.destroy();
      finish(new SafeWebFetchError("CANCELLED", "Fetch cancelled by AbortSignal.", { url: url.toString() }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const connectTimer = setTimeout(() => {
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      req.destroy();
      finish(new SafeWebFetchError("TIMEOUT", `Connection timed out after ${connectTimeoutMs}ms.`, { url: url.toString() }));
    }, connectTimeoutMs);
    if (connectTimer.unref) connectTimer.unref();

    const totalTimer = setTimeout(() => {
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      req.destroy();
      finish(new SafeWebFetchError("TIMEOUT", `Total request timed out after ${totalTimeoutMs}ms.`, { url: url.toString() }));
    }, totalTimeoutMs);
    if (totalTimer.unref) totalTimer.unref();

    req.on("error", (err) => {
      finish(new SafeWebFetchError("NETWORK_ERROR", `Network error: ${err.message}`, { url: url.toString() }));
    });

    req.end();
  });
}

// ─── HTML Content Extraction (Untrusted Data Only) ───────────────────────────

function extractMetaTag(html: string, names: string[]): string | undefined {
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re1 = new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']{1,300})["']`,
      "i"
    );
    const re2 = new RegExp(
      `<meta[^>]+content=["']([^"']{1,300})["'][^>]+(?:property|name)=["']${escaped}["']`,
      "i"
    );
    const match = html.match(re1) || html.match(re2);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return undefined;
}

export function extractReadablePage(params: {
  originalUrl: string;
  finalUrl: string;
  contentType: string;
  rawBody: string;
}): ExtractedWebPage {
  const { originalUrl, finalUrl, contentType, rawBody } = params;
  const parsedFinal = new URL(finalUrl);
  const domain = parsedFinal.hostname.replace(/^www\./i, "");

  let title = domain;
  let canonicalUrl = finalUrl;
  let publishedAt: string | undefined;
  let publisher = domain;

  if (contentType.includes("html")) {
    const titleMatch = rawBody.match(/<title[^>]*>([\s\S]{1,300}?)<\/title>/i);
    if (titleMatch?.[1]) {
      const cleanTitle = sanitizeHtmlLib(titleMatch[1], { allowedTags: [], allowedAttributes: {} })
        .replace(/\s+/g, " ")
        .trim();
      if (cleanTitle) title = cleanTitle.slice(0, 200);
    }

    const ogSite = extractMetaTag(rawBody, ["og:site_name", "application-name"]);
    if (ogSite) publisher = ogSite.slice(0, 120);

    const rawDate = extractMetaTag(rawBody, [
      "article:published_time",
      "og:published_time",
      "datePublished",
      "publish-date",
      "pubdate",
    ]);
    if (rawDate) {
      const d = new Date(rawDate);
      if (!Number.isNaN(d.getTime())) {
        publishedAt = d.toISOString();
      }
    }

    const canonMatch = rawBody.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']{1,2048})["']/i);
    if (canonMatch?.[1]) {
      try {
        const resolvedCanon = new URL(canonMatch[1], finalUrl);
        if (resolvedCanon.protocol === "http:" || resolvedCanon.protocol === "https:") {
          canonicalUrl = resolvedCanon.toString();
        }
      } catch {
        // Keep finalUrl
      }
    }
  }

  // Strip scripts, styles, noscript, iframes, and all HTML tags using existing sanitize-html
  const stripped = sanitizeHtmlLib(rawBody, {
    allowedTags: [],
    allowedAttributes: {},
    nonTextTags: ["style", "script", "textarea", "option", "noscript", "iframe", "svg", "math"],
  })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_EXTRACTED_TEXT_CHARS);

  return {
    url: originalUrl,
    finalUrl,
    canonicalUrl,
    domain,
    publisher,
    title,
    ...(publishedAt ? { publishedAt } : {}),
    retrievedAt: new Date().toISOString(),
    contentType,
    extractedText: stripped,
    byteLength: Buffer.byteLength(rawBody, "utf8"),
  };
}

// ─── SafeWebFetcher Service ──────────────────────────────────────────────────

export class SafeWebFetcher {
  private readonly dnsLookup: DnsLookupFn;
  private readonly httpRequest: RawHttpRequestFn;
  private readonly connectTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxConcurrent: number;
  private activeFetches = 0;

  constructor(deps: {
    dnsLookup?: DnsLookupFn;
    httpRequest?: RawHttpRequestFn;
    connectTimeoutMs?: number;
    totalTimeoutMs?: number;
    maxBytes?: number;
    maxConcurrent?: number;
  } = {}) {
    this.dnsLookup = deps.dnsLookup ?? defaultDnsLookup;
    this.httpRequest = deps.httpRequest ?? defaultPinnedHttpRequest;
    this.connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.totalTimeoutMs = deps.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.maxBytes = deps.maxBytes ?? MAX_RESPONSE_BYTES;
    this.maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_FETCHES;
  }

  /**
   * Resolves DNS and validates that EVERY returned IP address is public.
   * Rejects mixed public/private DNS responses to prevent SSRF bypasses.
   */
  public async resolveAndValidateHost(url: URL): Promise<DnsAddress> {
    let addresses: DnsAddress[];
    try {
      addresses = await this.dnsLookup(url.hostname);
    } catch (err: any) {
      throw new SafeWebFetchError(
        "DNS_RESOLUTION_FAILED",
        `DNS lookup failed for "${url.hostname}": ${err?.message || "unknown error"}`,
        { url: url.toString() }
      );
    }

    if (!Array.isArray(addresses) || addresses.length === 0) {
      throw new SafeWebFetchError(
        "DNS_RESOLUTION_FAILED",
        `DNS lookup returned zero addresses for "${url.hostname}".`,
        { url: url.toString() }
      );
    }

    for (const addr of addresses) {
      if (isProhibitedIp(addr.address)) {
        throw new SafeWebFetchError(
          "PROHIBITED_IP",
          `Blocked prohibited IP "${addr.address}" resolved for "${url.hostname}".`,
          { url: url.toString() }
        );
      }
    }

    return addresses[0];
  }

  /**
   * Fetches and extracts a web page with full SSRF validation, manual redirect
   * verification (max 3 hops), 1 MB cap, Content-Type allowlist, and AbortSignal.
   */
  public async fetchAndExtract(
    rawUrl: string,
    options: { signal?: AbortSignal } = {}
  ): Promise<ExtractedWebPage> {
    if (options.signal?.aborted) {
      throw new SafeWebFetchError("CANCELLED", "Fetch cancelled by AbortSignal.", { url: rawUrl });
    }
    if (this.activeFetches >= this.maxConcurrent) {
      throw new SafeWebFetchError(
        "NETWORK_ERROR",
        `Concurrent external fetch limit (${this.maxConcurrent}) reached.`
      );
    }

    this.activeFetches++;
    try {
      let currentUrl = validateCandidateUrl(rawUrl);
      const visited = new Set<string>([currentUrl.toString()]);

      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (options.signal?.aborted) {
          throw new SafeWebFetchError("CANCELLED", "Fetch cancelled by AbortSignal.", {
            url: currentUrl.toString(),
          });
        }

        const pinned = await this.resolveAndValidateHost(currentUrl);
        const res = await this.httpRequest({
          url: currentUrl,
          pinnedIp: pinned.address,
          family: pinned.family,
          connectTimeoutMs: this.connectTimeoutMs,
          totalTimeoutMs: this.totalTimeoutMs,
          maxBytes: this.maxBytes,
          ...(options.signal !== undefined && { signal: options.signal }),
        });

        // Manual redirect handling
        if (res.statusCode >= 300 && res.statusCode < 400) {
          const locHeader = res.headers["location"] ?? res.headers["Location"];
          const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
          if (!location) {
            throw new SafeWebFetchError("HTTP_ERROR", `Redirect ${res.statusCode} missing Location header.`, {
              status: res.statusCode,
              url: currentUrl.toString(),
            });
          }
          if (hop >= MAX_REDIRECT_HOPS) {
            throw new SafeWebFetchError(
              "REDIRECT_LIMIT_EXCEEDED",
              `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`,
              { url: currentUrl.toString() }
            );
          }

          let nextUrlStr: string;
          try {
            nextUrlStr = new URL(location, currentUrl).toString();
          } catch {
            throw new SafeWebFetchError("INVALID_URL", "Invalid redirect Location URL.", {
              url: currentUrl.toString(),
            });
          }

          if (visited.has(nextUrlStr)) {
            throw new SafeWebFetchError("REDIRECT_LOOP", `Detected redirect loop to "${nextUrlStr}".`, {
              url: nextUrlStr,
            });
          }
          visited.add(nextUrlStr);
          currentUrl = validateCandidateUrl(nextUrlStr);
          continue;
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          throw new SafeWebFetchError("HTTP_ERROR", `HTTP ${res.statusCode} fetching "${currentUrl.toString()}".`, {
            status: res.statusCode,
            url: currentUrl.toString(),
          });
        }

        const rawCt = res.headers["content-type"] ?? res.headers["Content-Type"];
        const ctHeader = (Array.isArray(rawCt) ? rawCt[0] : rawCt || "").toLowerCase();
        const mediaType = ctHeader.split(";")[0].trim();
        if (!ALLOWED_CONTENT_TYPES.includes(mediaType)) {
          throw new SafeWebFetchError(
            "UNSUPPORTED_CONTENT_TYPE",
            `Unsupported content-type "${mediaType || "unknown"}".`,
            { url: currentUrl.toString() }
          );
        }

        if (res.body.length > this.maxBytes) {
          throw new SafeWebFetchError(
            "RESPONSE_TOO_LARGE",
            `Response exceeded maximum allowed size (${this.maxBytes} bytes).`,
            { url: currentUrl.toString() }
          );
        }

        return extractReadablePage({
          originalUrl: rawUrl,
          finalUrl: currentUrl.toString(),
          contentType: mediaType,
          rawBody: res.body.toString("utf8"),
        });
      }

      throw new SafeWebFetchError("REDIRECT_LIMIT_EXCEEDED", `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}).`);
    } finally {
      this.activeFetches--;
    }
  }
}

export const safeWebFetcher = new SafeWebFetcher();
