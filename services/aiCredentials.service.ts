// =============================================================================
//  AI & MEDIA CREDENTIALS SERVICE (DB-FIRST ENCRYPTED STORE + HOT-RELOAD)
//  services/aiCredentials.service.ts
//
//  Design Decisions:
//  - Single source of truth for Admin-managed AI & Image Search API keys stored
//    encrypted (AES-256-GCM) in MongoDB (`ai_credentials`).
//  - Hot-reloads `providerRegistry` (GeminiProvider, AnthropicProvider) and
//    runtime media provider env slots immediately on save/delete — zero restart.
//  - Never returns plaintext keys to API callers; only masked preview + metadata.
// =============================================================================

import mongoose from "mongoose";
import { encryptSecret, decryptSecret, maskApiKey } from "../utils/cryptoVault";
import { providerRegistry, GeminiProvider, AnthropicProvider } from "../ai/provider";
const { AICredential } = require("../models/aiCredential.schema");

export type CredentialProviderId =
  | "gemini"
  | "anthropic"
  | "pexels"
  | "pixabay"
  | "unsplash"
  | "brave";

export interface CredentialProviderMeta {
  readonly provider: CredentialProviderId;
  readonly label: string;
  readonly category: "llm" | "media";
  readonly description: string;
  readonly envKey: string;
  readonly docsUrl: string;
  readonly placeholder: string;
}

export const CREDENTIAL_PROVIDERS: readonly CredentialProviderMeta[] = [
  {
    provider: "gemini",
    label: "Google Gemini",
    category: "llm",
    description: "Powers Gemini Carbon, Helium and Flash Lite: articles, outlines, translation, SEO, and charts.",
    envKey: "GEMINI_API_KEY",
    docsUrl: "https://aistudio.google.com/apikey",
    placeholder: "AIzaSy...",
  },
  {
    provider: "anthropic",
    label: "Anthropic Claude",
    category: "llm",
    description: "Powers Claude Sonnet 4.5 for warm, human-grade long-form article writing.",
    envKey: "ANTHROPIC_API_KEY",
    docsUrl: "https://console.anthropic.com/settings/keys",
    placeholder: "sk-ant-api03-...",
  },
  {
    provider: "pexels",
    label: "Pexels Stock Photos",
    category: "media",
    description: "Free commercial-safe workspace, developer, and tech photography (200 req/hr).",
    envKey: "PEXELS_API_KEY",
    docsUrl: "https://www.pexels.com/api/",
    placeholder: "Pexels API key...",
  },
  {
    provider: "pixabay",
    label: "Pixabay Illustrations",
    category: "media",
    description: "Free illustrations, vectors, and conceptual graphics for Smart Visual Assistant.",
    envKey: "PIXABAY_API_KEY",
    docsUrl: "https://pixabay.com/api/docs/",
    placeholder: "Pixabay API key...",
  },
  {
    provider: "unsplash",
    label: "Unsplash Photography",
    category: "media",
    description: "High-resolution editorial stock photography.",
    envKey: "UNSPLASH_ACCESS_KEY",
    docsUrl: "https://unsplash.com/developers",
    placeholder: "Unsplash Access Key...",
  },
  {
    provider: "brave",
    label: "Brave Image Search",
    category: "media",
    description: "Optional real-world web product photography & software screenshots.",
    envKey: "BRAVE_SEARCH_API_KEY",
    docsUrl: "https://brave.com/search/api/",
    placeholder: "BSA...",
  },
] as const;

const PROVIDER_META_MAP = new Map<CredentialProviderId, CredentialProviderMeta>(
  CREDENTIAL_PROVIDERS.map((p) => [p.provider, p])
);

export function isValidCredentialProvider(value: string): value is CredentialProviderId {
  return PROVIDER_META_MAP.has(value as CredentialProviderId);
}

export interface CredentialStatusView {
  provider: CredentialProviderId;
  label: string;
  category: "llm" | "media";
  description: string;
  docsUrl: string;
  placeholder: string;
  configured: boolean;
  source: "settings" | "env" | "none";
  maskedKey: string | null;
  updatedAt: string | null;
}

class AICredentialsService {
  private readonly memoryCache = new Map<CredentialProviderId, string>();
  private readonly dbManagedProviders = new Set<CredentialProviderId>();
  private initialized = false;

  /**
   * Applies a decrypted key (or removal) live into providerRegistry and runtime env.
   */
  private applyLiveProvider(provider: CredentialProviderId, apiKey: string | null): void {
    const meta = PROVIDER_META_MAP.get(provider);
    if (!meta) return;

    if (apiKey && apiKey.trim()) {
      const cleanKey = apiKey.trim();
      this.memoryCache.set(provider, cleanKey);
      process.env[meta.envKey] = cleanKey;

      if (provider === "gemini") {
        providerRegistry.register(new GeminiProvider(cleanKey));
      } else if (provider === "anthropic") {
        providerRegistry.register(new AnthropicProvider(cleanKey));
      }
    } else {
      this.memoryCache.delete(provider);
      delete process.env[meta.envKey];

      if (provider === "gemini" || provider === "anthropic") {
        providerRegistry.unregister(provider);
      }
    }
  }

  /**
   * Loads all encrypted credentials from MongoDB after DB connects and hot-registers
   * them into providerRegistry so Admin Settings take priority over .env.
   */
  async loadFromDatabase(): Promise<void> {
    if (mongoose.connection.readyState !== 1) return;
    try {
      const docs = await AICredential.find({}).lean();
      this.dbManagedProviders.clear();

      for (const doc of docs) {
        const provider = doc.provider as CredentialProviderId;
        if (!isValidCredentialProvider(provider)) continue;

        try {
          const plaintext = decryptSecret({
            encryptedKey: doc.encryptedKey,
            iv: doc.iv,
            authTag: doc.authTag,
          });
          this.dbManagedProviders.add(provider);
          this.applyLiveProvider(provider, plaintext);
        } catch (decErr: any) {
          console.warn(
            `[AICredentialsService] Failed to decrypt stored key for "${provider}":`,
            decErr?.message
          );
        }
      }

      this.initialized = true;
      if (docs.length > 0) {
        console.log(
          `[AICredentialsService] Loaded ${this.dbManagedProviders.size} encrypted provider key(s) from Settings DB.`
        );
      }
    } catch (err: any) {
      console.warn("[AICredentialsService] Could not load credentials from DB:", err?.message);
    }
  }

  getKey(provider: CredentialProviderId): string | undefined {
    const cached = this.memoryCache.get(provider);
    if (cached) return cached;
    const meta = PROVIDER_META_MAP.get(provider);
    if (!meta) return undefined;
    const envVal = (process.env[meta.envKey] || "").trim();
    return envVal || undefined;
  }

  async listStatus(): Promise<CredentialStatusView[]> {
    const dbMap = new Map<string, any>();
    if (mongoose.connection.readyState === 1) {
      const docs = await AICredential.find({})
        .select("provider maskedKey updatedAt")
        .lean();
      for (const doc of docs) {
        dbMap.set(doc.provider, doc);
      }
    }

    return CREDENTIAL_PROVIDERS.map((meta) => {
      const dbDoc = dbMap.get(meta.provider);
      if (dbDoc) {
        return {
          provider: meta.provider,
          label: meta.label,
          category: meta.category,
          description: meta.description,
          docsUrl: meta.docsUrl,
          placeholder: meta.placeholder,
          configured: true,
          source: "settings",
          maskedKey: dbDoc.maskedKey || "••••••••",
          updatedAt: dbDoc.updatedAt ? new Date(dbDoc.updatedAt).toISOString() : null,
        };
      }

      const envVal = (process.env[meta.envKey] || "").trim();
      if (envVal) {
        return {
          provider: meta.provider,
          label: meta.label,
          category: meta.category,
          description: meta.description,
          docsUrl: meta.docsUrl,
          placeholder: meta.placeholder,
          configured: true,
          source: "env",
          maskedKey: maskApiKey(envVal),
          updatedAt: null,
        };
      }

      return {
        provider: meta.provider,
        label: meta.label,
        category: meta.category,
        description: meta.description,
        docsUrl: meta.docsUrl,
        placeholder: meta.placeholder,
        configured: false,
        source: "none",
        maskedKey: null,
        updatedAt: null,
      };
    });
  }

  async saveKey(
    provider: CredentialProviderId,
    rawKey: string,
    adminUserId?: string
  ): Promise<CredentialStatusView> {
    const cleanKey = (rawKey || "").trim();
    if (!cleanKey || cleanKey.length < 8) {
      throw Object.assign(new Error("API key is too short or empty."), { status: 400 });
    }

    const encrypted = encryptSecret(cleanKey);
    const maskedKey = maskApiKey(cleanKey);

    const updated = await AICredential.findOneAndUpdate(
      { provider },
      {
        $set: {
          provider,
          encryptedKey: encrypted.encryptedKey,
          iv: encrypted.iv,
          authTag: encrypted.authTag,
          maskedKey,
          ...(adminUserId && mongoose.Types.ObjectId.isValid(adminUserId)
            ? { updatedBy: adminUserId }
            : {}),
        },
      },
      { upsert: true, new: true }
    ).lean();

    this.dbManagedProviders.add(provider);
    this.applyLiveProvider(provider, cleanKey);

    const meta = PROVIDER_META_MAP.get(provider)!;
    return {
      provider,
      label: meta.label,
      category: meta.category,
      description: meta.description,
      docsUrl: meta.docsUrl,
      placeholder: meta.placeholder,
      configured: true,
      source: "settings",
      maskedKey,
      updatedAt: updated?.updatedAt ? new Date(updated.updatedAt).toISOString() : new Date().toISOString(),
    };
  }

  async removeKey(provider: CredentialProviderId): Promise<{ removed: boolean }> {
    await AICredential.deleteOne({ provider });
    this.dbManagedProviders.delete(provider);
    this.applyLiveProvider(provider, null);
    return { removed: true };
  }

  /**
   * Performs a live lightweight connectivity/auth check against the target provider.
   */
  async testKey(
    provider: CredentialProviderId,
    overrideKey?: string
  ): Promise<{ ok: boolean; message: string; latencyMs: number }> {
    const key = (overrideKey || "").trim() || this.getKey(provider);
    if (!key) {
      return { ok: false, message: "No API key provided or saved for this provider.", latencyMs: 0 };
    }

    const started = Date.now();
    try {
      let resp: Response;
      switch (provider) {
        case "gemini":
          resp = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}&pageSize=1`,
            { signal: AbortSignal.timeout(8000) }
          );
          break;
        case "anthropic":
          resp = await fetch("https://api.anthropic.com/v1/models", {
            headers: {
              "x-api-key": key,
              "anthropic-version": "2023-06-01",
            },
            signal: AbortSignal.timeout(8000),
          });
          break;
        case "pexels":
          resp = await fetch("https://api.pexels.com/v1/search?query=computer&per_page=1", {
            headers: { Authorization: key },
            signal: AbortSignal.timeout(8000),
          });
          break;
        case "pixabay":
          resp = await fetch(
            `https://pixabay.com/api/?key=${encodeURIComponent(key)}&q=computer&per_page=3`,
            { signal: AbortSignal.timeout(8000) }
          );
          break;
        case "unsplash":
          resp = await fetch("https://api.unsplash.com/search/photos?query=computer&per_page=1", {
            headers: { Authorization: `Client-ID ${key}` },
            signal: AbortSignal.timeout(8000),
          });
          break;
        case "brave":
          resp = await fetch("https://api.search.brave.com/res/v1/images/search?q=computer&count=1", {
            headers: { "X-Subscription-Token": key, Accept: "application/json" },
            signal: AbortSignal.timeout(8000),
          });
          break;
      }

      const latencyMs = Date.now() - started;
      if (resp.ok) {
        return { ok: true, message: "Connected successfully — API key is valid.", latencyMs };
      }
      if (resp.status === 401 || resp.status === 403) {
        return { ok: false, message: `Authentication failed (HTTP ${resp.status}). Check your API key.`, latencyMs };
      }
      if (resp.status === 429) {
        return { ok: true, message: "Key is valid, but provider rate limit is currently reached (HTTP 429).", latencyMs };
      }
      return { ok: false, message: `Provider responded with HTTP ${resp.status}.`, latencyMs };
    } catch (err: any) {
      return {
        ok: false,
        message: err?.name === "TimeoutError" ? "Connection timed out after 8s." : err?.message || "Connection test failed.",
        latencyMs: Date.now() - started,
      };
    }
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

export const aiCredentialsService = new AICredentialsService();
