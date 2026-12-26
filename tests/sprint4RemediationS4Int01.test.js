/**
 * =============================================================================
 *  SPRINT 4 REMEDIATION TEST SUITE — S4-INT-01 (HTTP PIPELINE, AIJOB RESUME
 *  DISPATCH, POST.AICONTEXT PERSISTENCE & PUBLIC API ISOLATION)
 *  tests/sprint4RemediationS4Int01.test.js
 *
 *  Runs 100% offline with local Express HTTP server, in-memory models, and
 *  mocked search/fetcher/LLM boundaries (zero live network or MongoDB writes):
 *    GEMINI_API_KEY= GOOGLE_API_KEY= node -r ts-node/register tests/sprint4RemediationS4Int01.test.js
 * =============================================================================
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");

const ORIGINAL_SECRET_KEY = process.env.SECRET_KEY;
const ORIGINAL_GEMINI_KEY = process.env.GEMINI_API_KEY;
const ORIGINAL_GOOGLE_KEY = process.env.GOOGLE_API_KEY;
process.env.SECRET_KEY = "sprint4-s4int01-ephemeral-unit-test-jwt-secret";
delete process.env.GEMINI_API_KEY;
delete process.env.GOOGLE_API_KEY;

const {
  User,
  Post,
  PostTranslation,
  PostDraft,
  ArticleVersion,
  Category,
  Tag,
  Media,
  BrandVoice,
  AIJob,
} = require("../models");
const AIController = require("../controllers/ai.controller");
const { providerRegistry } = require("../ai/provider");
const {
  webSearchProviderRegistry,
  safeWebFetcher,
  validateResearchReport,
  factCheckValidationService,
  validateAEOReport,
} = require("../ai/research");
const {
  WorkflowCheckpointService,
  StaleWorkerError,
  workflowJobProcessor,
  CHECKPOINT_SCHEMA_VERSION,
} = require("../ai/workflow");
const {
  defaultRateLimitStore,
  AI_WORKLOAD_LIMITS,
} = require("../middlewares/aiRateLimit.middleware");
const { ConcurrencyLimitError } = require("../ai/execution");
const { aiUsageService } = require("../ai/usage/service/aiUsage.service");
const postService = require("../services/post.services");
const {
  sanitizeAiContext,
  serializePublicPost,
} = require("../utils/articleContract");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}`);
    console.error("   ", err && err.stack ? err.stack : err);
  }
}

function oid(hexSuffix) {
  return new mongoose.Types.ObjectId(hexSuffix.padStart(24, "0").slice(0, 24));
}

function cloneDoc(doc, backingMap) {
  if (!doc) return null;
  const copy = JSON.parse(JSON.stringify(doc));
  if (doc._id instanceof mongoose.Types.ObjectId) copy._id = doc._id;
  if (doc.user instanceof mongoose.Types.ObjectId) copy.user = doc.user;
  if (doc.author instanceof mongoose.Types.ObjectId) copy.author = doc.author;
  if (doc.postId instanceof mongoose.Types.ObjectId) copy.postId = doc.postId;
  if (doc.lockExpiresAt instanceof Date) copy.lockExpiresAt = new Date(doc.lockExpiresAt);
  if (doc.lockedAt instanceof Date) copy.lockedAt = new Date(doc.lockedAt);
  if (doc.runAt instanceof Date) copy.runAt = new Date(doc.runAt);
  if (doc.createdAt instanceof Date) copy.createdAt = new Date(doc.createdAt);
  if (doc.updatedAt instanceof Date) copy.updatedAt = new Date(doc.updatedAt);
  copy.toObject = function () {
    const plain = { ...this };
    delete plain.toObject;
    delete plain.save;
    return plain;
  };
  copy.save = async function () {
    if (backingMap && this._id) {
      const target = backingMap.get(String(this._id));
      if (target) {
        const plain = { ...this };
        delete plain.toObject;
        delete plain.save;
        Object.assign(target, plain);
      }
    }
    return this;
  };
  return copy;
}

function makeChainQuery(resolver) {
  const q = {
    select() { return q; },
    populate() { return q; },
    sort() { return q; },
    limit() { return q; },
    skip() { return q; },
    lean() {
      return Promise.resolve().then(resolver).then((val) => {
        if (Array.isArray(val)) {
          return val.map((item) => {
            if (!item) return item;
            const c = { ...item };
            delete c.toObject;
            return c;
          });
        }
        if (val && typeof val === "object") {
          const c = { ...val };
          delete c.toObject;
          return c;
        }
        return val;
      });
    },
    then(resolve, reject) {
      return Promise.resolve().then(resolver).then(resolve, reject);
    },
  };
  return q;
}

function matchesCondition(val, cond) {
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !Array.isArray(cond)) {
    if ("$in" in cond) return cond.$in.map(String).includes(String(val));
    if ("$ne" in cond) return String(val) !== String(cond.$ne);
    if ("$lte" in cond) return val != null && new Date(val).getTime() <= new Date(cond.$lte).getTime();
  }
  if (val instanceof Date && cond instanceof Date) return val.getTime() === cond.getTime();
  if (val == null && cond == null) return val === cond;
  return String(val) === String(cond) || val === cond;
}

function matchesFilter(doc, filter = {}) {
  for (const [k, v] of Object.entries(filter)) {
    if (k === "$or") {
      if (!v.some((sub) => matchesFilter(doc, sub))) return false;
    } else if (!matchesCondition(doc[k], v)) {
      return false;
    }
  }
  return true;
}

function applyMongoUpdate(doc, update = {}) {
  for (const [k, v] of Object.entries(update)) {
    if (!k.startsWith("$")) {
      if (k.includes(".")) {
        const parts = k.split(".");
        let cur = doc;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = v;
      } else {
        doc[k] = v;
      }
    }
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.includes(".")) {
        const parts = k.split(".");
        let cur = doc;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = v;
      } else {
        doc[k] = v;
      }
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      if (!doc[k].includes(v)) doc[k].push(v);
    }
  }
  if (update.$unset) {
    for (const k of Object.keys(update.$unset)) {
      delete doc[k];
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      doc[k] = (doc[k] || 0) + v;
    }
  }
  doc.updatedAt = new Date();
}

function httpJson(baseUrl, method, path, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const url = new URL(path, baseUrl);
    const req = http.request(
      url,
      {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          let json = null;
          try { json = raw ? JSON.parse(raw) : null; } catch {}
          resolve({ status: res.statusCode, headers: res.headers, body: json, raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const SAMPLE_IDEA = {
  id: "idea-s4-e2e",
  title: "Zero-Downtime PostgreSQL Logical Replication",
  hook: "Migrate high-throughput OLTP clusters with sub-second cutover.",
  contentType: "guide",
  category: "Databases",
  targetAudience: "Backend Engineers",
  difficulty: "advanced",
  searchIntent: "informational",
  keywords: ["PostgreSQL", "Logical Replication", "Zero Downtime"],
};

const SAMPLE_BRIEF = {
  targetAudience: ["Backend Engineers", "Database Reliability Engineers"],
  tone: "Technical",
  length: "Medium — 1,500–2,500 words",
  category: "Databases",
  objective: "Educate",
};

const SAMPLE_OUTLINE = {
  title: "Zero-Downtime PostgreSQL Logical Replication",
  introduction:
    "PostgreSQL logical replication streams WAL changes at row granularity, enabling sub-second major-version cutovers without table locks.",
  sections: [
    {
      id: "sec-1",
      heading: "How Logical Replication Decodes WAL Segments",
      purpose: "Explain pgoutput logical decoding slots and replication lag monitoring.",
      keyPoints: ["pgoutput plugin", "pg_stat_replication lag metrics"],
    },
    {
      id: "sec-2",
      heading: "Safe Cutover Checklist and Sequence Sync",
      purpose: "Show how sequence values and DDL freezes prevent primary-key collisions.",
      keyPoints: ["Sequence state sync", "Read-only fence before switchover"],
    },
  ],
  conclusion:
    "With logical decoding slots, sequence synchronization, and strict read-only fencing, PostgreSQL major upgrades complete cleanly.",
  faq: [
    {
      question: "Does PostgreSQL logical replication replicate sequence values automatically?",
      answerDirection: "Explain why sequences require explicit sync before cutover in PostgreSQL 14-16.",
    },
  ],
};

async function run() {
  console.log("\n=========================================================================");
  console.log("  SPRINT 4 REMEDIATION SUITE — S4-INT-01 E2E HTTP, RESUME & PERSISTENCE");
  console.log("=========================================================================\n");

  const authorId = oid("1001");
  const otherUserId = oid("1002");
  const adminId = oid("1009");
  const rateLimitUserId = oid("1003");
  const ownedBrandVoiceId = oid("2001");
  const foreignBrandVoiceId = oid("2002");
  const categoryId = oid("3001");

  const usersByEmail = new Map([
    ["author@openidear.test", { _id: authorId, email: "author@openidear.test", username: "author1", role: 0, activate: true }],
    ["other@openidear.test", { _id: otherUserId, email: "other@openidear.test", username: "other2", role: 0, activate: true }],
    ["admin@openidear.test", { _id: adminId, email: "admin@openidear.test", username: "admin9", role: 1, activate: true }],
    ["rl@openidear.test", { _id: rateLimitUserId, email: "rl@openidear.test", username: "rl3", role: 0, activate: true }],
  ]);

  const authorToken = jwt.sign({ email: "author@openidear.test", id: String(authorId) }, process.env.SECRET_KEY, { expiresIn: "1h" });
  const otherToken = jwt.sign({ email: "other@openidear.test", id: String(otherUserId) }, process.env.SECRET_KEY, { expiresIn: "1h" });
  const rlToken = jwt.sign({ email: "rl@openidear.test", id: String(rateLimitUserId) }, process.env.SECRET_KEY, { expiresIn: "1h" });

  // In-memory collections
  const aiJobs = new Map();
  const posts = new Map();
  const translations = new Map();
  const versions = new Map();

  const originals = [];
  function patch(target, key, impl) {
    originals.push([target, key, target[key]]);
    target[key] = impl;
  }

  // Track stage invocations & failure hooks
  const callCounts = {
    search: 0,
    fetch: 0,
    researchSynthesis: 0,
    outline: 0,
    writer: 0,
    factCheck: 0,
  };
  let failOnOperation = null; // e.g. "factCheck" | "writer" | "concurrency" | "slowWriter"
  let slowWriterResolve = null;

  const origGeminiProvider = (() => {
    try { return providerRegistry.get("gemini"); } catch { return null; }
  })();
  const origDefaultProvider = (() => {
    try { return providerRegistry.getDefault(); } catch { return null; }
  })();
  const origSearchProvider = webSearchProviderRegistry.getDefault();

  let server = null;

  try {
    // ── Patch In-Memory Models ─────────────────────────────────────────────
    patch(User, "findOne", (filter) => makeChainQuery(() => usersByEmail.get(filter?.email) || null));
    patch(aiUsageService, "recordUsage", async (dto) => dto);

    patch(BrandVoice, "findById", (id) =>
      makeChainQuery(() => {
        if (String(id) === String(ownedBrandVoiceId)) {
          return {
            _id: ownedBrandVoiceId,
            user: authorId,
            name: "Principal DBA Voice",
            tone: "precise and evidence-driven",
            codeStyle: "SQL with explicit lock timeouts",
          };
        }
        if (String(id) === String(foreignBrandVoiceId)) {
          return {
            _id: foreignBrandVoiceId,
            user: otherUserId,
            name: "Other User Voice",
            tone: "casual",
          };
        }
        return null;
      })
    );

    // AIJob atomic store
    patch(AIJob, "create", async (data) => {
      const _id = data._id ? String(data._id) : new mongoose.Types.ObjectId().toString();
      const doc = {
        attempts: 0,
        maxAttempts: 3,
        checkpointSeq: 0,
        retryable: true,
        runAt: new Date(),
        ...data,
        _id,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      aiJobs.set(_id, doc);
      return cloneDoc(doc);
    });
    patch(AIJob, "findById", (id) => makeChainQuery(() => cloneDoc(aiJobs.get(String(id)) || null)));
    patch(AIJob, "findOne", (filter) =>
      makeChainQuery(() => {
        for (const doc of aiJobs.values()) {
          if (matchesFilter(doc, filter)) return cloneDoc(doc);
        }
        return null;
      })
    );
    patch(AIJob, "findOneAndUpdate", (filter, update) =>
      makeChainQuery(() => {
        for (const doc of aiJobs.values()) {
          if (matchesFilter(doc, filter)) {
            applyMongoUpdate(doc, update);
            return cloneDoc(doc);
          }
        }
        return null;
      })
    );
    patch(AIJob, "updateMany", async (filter, update) => {
      let modifiedCount = 0;
      for (const doc of aiJobs.values()) {
        if (matchesFilter(doc, filter)) {
          applyMongoUpdate(doc, update);
          modifiedCount++;
        }
      }
      return { modifiedCount };
    });

    // Post / PostTranslation / ArticleVersion / Category / Tag / Media stores
    patch(Category, "findById", (id) => makeChainQuery(() => ({ _id: id, name: "Databases", slug: "databases" })));
    patch(Category, "findOne", () => makeChainQuery(() => ({ _id: categoryId, name: "Databases", slug: "databases" })));
    patch(Tag, "findOne", (f) => makeChainQuery(() => ({ _id: oid("4001"), name: f?.name || "postgresql" })));
    patch(Tag, "create", async (d) => ({ _id: new mongoose.Types.ObjectId(), name: d.name }));
    patch(Media, "findById", () => makeChainQuery(() => null));

    patch(Post, "create", async (data) => {
      const _id = data._id || new mongoose.Types.ObjectId();
      const doc = { ...data, _id, createdAt: new Date(), updatedAt: new Date() };
      posts.set(String(_id), doc);
      return cloneDoc(doc, posts);
    });
    patch(Post, "findById", (id) => makeChainQuery(() => cloneDoc(posts.get(String(id)) || null, posts)));
    patch(Post, "findOne", (filter) =>
      makeChainQuery(() => {
        for (const doc of posts.values()) {
          if (matchesFilter(doc, filter)) return cloneDoc(doc, posts);
        }
        return null;
      })
    );
    patch(Post, "findByIdAndUpdate", (id, update) =>
      makeChainQuery(() => {
        const doc = posts.get(String(id));
        if (!doc) return null;
        applyMongoUpdate(doc, update);
        return cloneDoc(doc, posts);
      })
    );
    patch(Post, "findByIdAndDelete", (id) =>
      makeChainQuery(() => {
        const doc = posts.get(String(id));
        posts.delete(String(id));
        return cloneDoc(doc, posts);
      })
    );

    patch(PostDraft, "findById", () => ({ lean: async () => null }));
    patch(PostTranslation, "create", async (data) => {
      const _id = data._id || new mongoose.Types.ObjectId();
      const doc = { ...data, _id, createdAt: new Date(), updatedAt: new Date() };
      translations.set(String(_id), doc);
      return cloneDoc(doc, translations);
    });
    patch(PostTranslation, "findOne", (filter) =>
      makeChainQuery(() => {
        for (const doc of translations.values()) {
          if (matchesFilter(doc, filter)) return cloneDoc(doc, translations);
        }
        return null;
      })
    );
    patch(PostTranslation, "find", (filter = {}) =>
      makeChainQuery(() => {
        const out = [];
        for (const doc of translations.values()) {
          if (matchesFilter(doc, filter)) out.push(cloneDoc(doc, translations));
        }
        return out;
      })
    );
    patch(PostTranslation, "findOneAndUpdate", (filter, update, opts = {}) =>
      makeChainQuery(() => {
        for (const doc of translations.values()) {
          if (matchesFilter(doc, filter)) {
            applyMongoUpdate(doc, update);
            return cloneDoc(doc, translations);
          }
        }
        if (opts.upsert) {
          const _id = new mongoose.Types.ObjectId();
          const doc = { _id, ...filter, createdAt: new Date(), updatedAt: new Date() };
          applyMongoUpdate(doc, update);
          translations.set(String(_id), doc);
          return cloneDoc(doc, translations);
        }
        return null;
      })
    );
    patch(PostTranslation, "countDocuments", async (filter = {}) => {
      let c = 0;
      for (const doc of translations.values()) {
        if (matchesFilter(doc, filter)) c++;
      }
      return c;
    });

    patch(ArticleVersion, "findOne", (filter) =>
      makeChainQuery(() => {
        const matching = [];
        for (const v of versions.values()) {
          if (matchesFilter(v, filter)) matching.push(v);
        }
        matching.sort((a, b) => (b.versionNumber || 0) - (a.versionNumber || 0));
        return cloneDoc(matching[0] || null);
      })
    );
    patch(require("../services/articleVersion.services").articleVersionService, "recordLiveText", async () => null);
    patch(ArticleVersion, "create", async (data) => {
      const _id = new mongoose.Types.ObjectId();
      const doc = { ...data, _id, versionNumber: versions.size + 1, createdAt: new Date() };
      versions.set(String(_id), doc);
      return cloneDoc(doc);
    });

    // ── Mock External Search, Fetcher & LLM Provider ──────────────────────
    webSearchProviderRegistry.register(
      {
        name: "mock-s4-search",
        async search({ query }) {
          callCounts.search++;
          return {
            provider: "mock-s4-search",
            query,
            results: [
              {
                url: "https://postgresql.org/docs/16/logical-replication.html",
                title: "PostgreSQL 16 Documentation — Logical Replication",
                snippet:
                  "Logical replication uses a publish and subscribe model with pgoutput logical decoding slots. Sequence data is not replicated automatically in PostgreSQL 16.",
                publisher: "PostgreSQL Global Development Group",
              },
            ],
          };
        },
      },
      true
    );

    patch(safeWebFetcher, "fetchAndExtract", async (url) => {
      callCounts.fetch++;
      return {
        url,
        canonicalUrl: url,
        domain: "postgresql.org",
        publisher: "PostgreSQL Global Development Group",
        title: "PostgreSQL 16 Documentation — Logical Replication",
        extractedText:
          "Logical replication uses a publish and subscribe model with pgoutput logical decoding slots. Sequence data is not replicated automatically in PostgreSQL 16, so sequences must be synchronized before cutover.",
        byteLength: 215,
        contentType: "text/html",
        retrievedAt: new Date().toISOString(),
      };
    });

    const extractPromptText = (messages) =>
      Array.isArray(messages)
        ? messages.map((m) => (typeof m?.content === "string" ? m.content : JSON.stringify(m))).join("\n")
        : JSON.stringify(messages || "");

    const writerMarkdown = [
      "PostgreSQL logical replication streams write-ahead log (WAL) changes at row level using `pgoutput`, enabling sub-second database cutovers without extended downtime.",
      "",
      "## How Logical Replication Decodes WAL Segments",
      "PostgreSQL logical replication uses a publish and subscribe model backed by `pgoutput` logical decoding slots. Replication lag should be monitored continuously through `pg_stat_replication`.",
      "",
      "## Safe Cutover Checklist and Sequence Sync",
      "Sequence values are not replicated automatically in PostgreSQL 16, so engineers must synchronize sequence states after placing the primary in read-only mode. Some unverified rumors claim logical replication reduces CPU usage by 94% on every workload.",
      "",
      "## Frequently Asked Questions",
      "### Does PostgreSQL logical replication replicate sequence values automatically?",
      "No. In PostgreSQL 16, sequence states are not replicated automatically and must be synchronized explicitly during the cutover window.",
      "",
      "## Conclusion",
      "Combining `pgoutput` slots, explicit sequence synchronization, and read-only fencing delivers predictable PostgreSQL upgrades.",
    ].join("\n");

    const mockProvider = {
      id: "gemini",
      name: "gemini",
      isAvailable: () => true,
      async generate(messages, options) {
        if (failOnOperation === "concurrency") {
          throw new ConcurrencyLimitError({ scope: "user", workload: "ai_content_studio", limit: 2, active: 2 });
        }
        if (options?.signal?.aborted) {
          const abortErr = new Error("Aborted");
          abortErr.code = "CANCELLED";
          throw abortErr;
        }
        return {
          text: writerMarkdown,
          usage: { inputTokens: 180, outputTokens: 260, totalTokens: 440 },
        };
      },
      async generateJSON(messages, _schema, options) {
        if (failOnOperation === "concurrency") {
          throw new ConcurrencyLimitError({ scope: "user", workload: "ai_content_studio", limit: 2, active: 2 });
        }
        const promptText = extractPromptText(messages);

        // 1. Research synthesis prompt (`research.v1.md`)
        if (promptText.includes("UNTRUSTED_SOURCE_DATA") || promptText.includes("Research Synthesis Analyst")) {
          callCounts.researchSynthesis++;
          return {
            data: {
              findings: [
                {
                  statement:
                    "PostgreSQL 16 logical replication uses pgoutput logical decoding slots and does not replicate sequence data automatically.",
                  sourceIds: ["src_1"],
                  evidenceSummary:
                    "Directly stated in PostgreSQL 16 logical replication documentation.",
                  classification: "supported",
                  evidenceSnippet:
                    "Logical replication uses a publish and subscribe model with pgoutput logical decoding slots. Sequence data is not replicated automatically in PostgreSQL 16.",
                },
              ],
              limitations: [],
            },
            usage: { inputTokens: 140, outputTokens: 160, totalTokens: 300 },
          };
        }

        // 2. FactCheck prompt (`fact-check.v1.md`)
        if (promptText.includes("not_verifiable") || promptText.includes("insufficient_evidence") || promptText.includes("claimText")) {
          if (failOnOperation === "factCheck") {
            const err = new Error("Simulated transient 503 during fact-check stage");
            err.status = 503;
            throw err;
          }
          if (failOnOperation === "permanentFactCheck") {
            const err = new Error("Invalid permanent schema violation");
            err.status = 400;
            err.code = "VALIDATION_ERROR";
            throw err;
          }
          callCounts.factCheck++;
          return {
            data: {
              claims: [
                {
                  claimText: "Sequence values are not replicated automatically in PostgreSQL 16.",
                  category: "technical_spec",
                  sectionHeading: "Safe Cutover Checklist and Sequence Sync",
                  contextExcerpt: "Sequence values are not replicated automatically in PostgreSQL 16",
                  classification: "supported",
                  sourceIds: ["src_1"],
                  evidenceExplanation: "Confirmed directly by retrieved PostgreSQL 16 documentation (src_1).",
                  uncertaintyNote: "Applies to PostgreSQL 16 built-in logical replication.",
                },
                {
                  claimText: "Logical replication reduces CPU usage by 94% on every workload.",
                  category: "quantitative",
                  sectionHeading: "Safe Cutover Checklist and Sequence Sync",
                  contextExcerpt: "reduces CPU usage by 94% on every workload",
                  classification: "insufficient_evidence",
                  sourceIds: [],
                  evidenceExplanation: "No retrieved source supports a 94% CPU reduction.",
                  uncertaintyNote: "Unverified quantitative claim.",
                  revisionSuggestion: "Remove the 94% CPU reduction claim or cite a reproducible benchmark.",
                },
              ],
            },
            usage: { inputTokens: 200, outputTokens: 240, totalTokens: 440 },
          };
        }

        // 3. Writer prompt (`writer.v1.md`)
        if (
          promptText.includes("visualSuggestions") ||
          promptText.includes("estimatedReadingTime") ||
          promptText.includes("wordCount") ||
          promptText.includes("Write the complete") ||
          promptText.includes("article in Markdown")
        ) {
          if (failOnOperation === "writer") {
            const err = new Error("Simulated transient upstream 503 during writer");
            err.status = 503;
            throw err;
          }
          if (failOnOperation === "slowWriter") {
            await new Promise((resolve, reject) => {
              slowWriterResolve = resolve;
              const sig = options?.signal;
              if (sig) {
                if (sig.aborted) {
                  const abortErr = new Error("Aborted");
                  abortErr.code = "CANCELLED";
                  return reject(abortErr);
                }
                sig.addEventListener(
                  "abort",
                  () => {
                    const abortErr = new Error("Aborted by cancel endpoint");
                    abortErr.code = "CANCELLED";
                    reject(abortErr);
                  },
                  { once: true }
                );
              }
            });
          }
          callCounts.writer++;
          return {
            data: {
              markdown: writerMarkdown,
              wordCount: 165,
              estimatedReadingTime: 1,
              visualSuggestions: [],
            },
            usage: { inputTokens: 220, outputTokens: 320, totalTokens: 540 },
          };
        }

        // 4. Outline generation (`content-studio-outline.v1.md`)
        callCounts.outline++;
        return {
          data: SAMPLE_OUTLINE,
          usage: { inputTokens: 120, outputTokens: 180, totalTokens: 300 },
        };
      },
      async *stream() {
        return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      },
    };

    providerRegistry.register(mockProvider, true);

    // ── Boot Local Express Server Mounting Real AIController ──────────────
    const app = express();
    app.use(express.json({ limit: "2mb" }));
    const aiController = new AIController();
    app.use("/", aiController._router);

    server = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    // =========================================================================
    //  PHASE 2 TESTS — S4-INT-01.1: HTTP PIPELINE EXPOSURE & SECURITY
    // =========================================================================

    await test("1. S4-INT-01.1: Unauthenticated POST /ai/v1/content-studio/generate is rejected with 401", async () => {
      const res = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        body: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF },
      });
      assert.strictEqual(res.status, 401);
    });

    await test("2. S4-INT-01.1: Rejects non-boolean Sprint 4 flags, invalid locale, invalid outline, and malformed articleId with 400", async () => {
      const badBool = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF, enableResearch: "true" },
      });
      assert.strictEqual(badBool.status, 400);
      assert.match(badBool.body.error, /enableResearch must be a boolean/);

      const badLocale = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF, language: "de" },
      });
      assert.strictEqual(badLocale.status, 400);

      const badOutline = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: SAMPLE_IDEA,
          contentBrief: SAMPLE_BRIEF,
          outline: { title: "Bad", introduction: "x", sections: [], conclusion: "y" },
        },
      });
      assert.strictEqual(badOutline.status, 400);

      const badArticleId = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF, articleId: "not-an-oid" },
      });
      assert.strictEqual(badArticleId.status, 400);
    });

    await test("3. S4-INT-01.1: Rejects unowned articleId (403) and cross-user brandVoiceId (403)", async () => {
      const otherPost = await Post.create({
        _id: oid("5001"),
        title: "Other User Draft",
        slug: "other-user-draft",
        author: otherUserId,
        published: false,
        del_flag: 0,
      });

      const unownedArticle = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: SAMPLE_IDEA,
          contentBrief: SAMPLE_BRIEF,
          articleId: String(otherPost._id),
        },
      });
      assert.strictEqual(unownedArticle.status, 403);

      const foreignBv = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: SAMPLE_IDEA,
          contentBrief: SAMPLE_BRIEF,
          brandVoiceId: String(foreignBrandVoiceId),
        },
      });
      assert.strictEqual(foreignBv.status, 403);
    });

    await test("4. S4-INT-01.1: Executes all 3 Sprint 4 stages over HTTP, ignores spoofed userId/requestId/featureId, preserves caller outline without extra LLM call, and enforces published:false", async () => {
      Object.keys(callCounts).forEach((k) => { callCounts[k] = 0; });

      const res = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          userId: String(otherUserId), // Spoofed — MUST be ignored
          requestId: "spoofed-req-id", // Spoofed — MUST be ignored
          featureId: "spoofed-feature",
          idea: SAMPLE_IDEA,
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          enableResearch: true,
          researchQuery: "PostgreSQL 16 logical replication sequence sync",
          enableFactCheck: true,
          enableAEO: true,
          brandVoiceId: String(ownedBrandVoiceId),
          language: "en",
        },
      });

      assert.strictEqual(res.status, 200, `Expected 200, got ${res.status}: ${res.raw}`);
      assert.strictEqual(res.body.status, "success");
      assert.ok(res.body.jobId);
      assert.strictEqual(res.body.isReplayed, false);
      assert.strictEqual(res.body.data.published, false);
      assert.strictEqual(res.body.data.requiresHumanApproval, true);
      assert.NotStrictEqual?.(res.body.data.requestId, "spoofed-req-id");
      assert.notStrictEqual(res.body.data.requestId, "spoofed-req-id");

      // Caller-supplied outline preserved directly without redundant OutlineAgent LLM call
      assert.strictEqual(callCounts.outline, 0);
      assert.strictEqual(callCounts.search, 1);
      assert.strictEqual(callCounts.fetch, 1);
      assert.strictEqual(callCounts.researchSynthesis, 1);
      assert.strictEqual(callCounts.writer, 1);
      assert.strictEqual(callCounts.factCheck, 1);

      // All 3 Sprint 4 reports present & valid
      assert.ok(res.body.data.researchReport);
      assert.ok(res.body.data.factCheckReport);
      assert.ok(res.body.data.aeoReport);
      assert.strictEqual(res.body.data.factCheckReport.reviewRequired, true);
      assert.strictEqual(res.body.data.reviewRequired, true);
      assert.strictEqual(res.body.job.checkpoint, undefined, "Safe job view must never leak raw checkpoint");

      // Stored AIJob owner is verified authorId, never spoofed otherUserId
      const storedJob = aiJobs.get(res.body.jobId);
      assert.strictEqual(String(storedJob.user), String(authorId));
      assert.strictEqual(storedJob.status, "completed");

      // Alias endpoint replays completed idempotent result without re-running LLM calls
      const replayRes = await httpJson(baseUrl, "POST", "/api/ai/content-studio/generate", {
        token: authorToken,
        body: {
          idea: SAMPLE_IDEA,
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          enableResearch: true,
          researchQuery: "PostgreSQL 16 logical replication sequence sync",
          enableFactCheck: true,
          enableAEO: true,
          brandVoiceId: String(ownedBrandVoiceId),
          language: "en",
        },
      });
      assert.strictEqual(replayRes.status, 200);
      assert.strictEqual(replayRes.body.isReplayed, true);
      assert.strictEqual(replayRes.body.jobId, res.body.jobId);
      assert.strictEqual(callCounts.writer, 1, "Idempotent replay must not re-run WriterAgent");
    });

    await test("5. S4-INT-01.1: Independent flag combinations (Research-only, FactCheck-only, AEO-only) execute cleanly over HTTP", async () => {
      const researchOnly = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-res-only" },
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          enableResearch: true,
          enableFactCheck: false,
          enableAEO: false,
        },
      });
      assert.strictEqual(researchOnly.status, 200);
      assert.ok(researchOnly.body.data.researchReport);
      assert.strictEqual(researchOnly.body.data.factCheckReport, undefined);
      assert.strictEqual(researchOnly.body.data.aeoReport, undefined);

      const factCheckOnly = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-fc-only" },
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          enableResearch: false,
          enableFactCheck: true,
          enableAEO: false,
        },
      });
      assert.strictEqual(factCheckOnly.status, 200);
      assert.strictEqual(factCheckOnly.body.data.researchReport, undefined);
      assert.ok(factCheckOnly.body.data.factCheckReport);
      assert.strictEqual(factCheckOnly.body.data.factCheckReport.status, "insufficient_evidence");
      assert.strictEqual(factCheckOnly.body.data.aeoReport, undefined);

      const aeoOnly = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-aeo-only" },
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          enableResearch: false,
          enableFactCheck: false,
          enableAEO: true,
        },
      });
      assert.strictEqual(aeoOnly.status, 200);
      assert.strictEqual(aeoOnly.body.data.researchReport, undefined);
      assert.strictEqual(aeoOnly.body.data.factCheckReport, undefined);
      assert.ok(aeoOnly.body.data.aeoReport);
      const citationEntry = aeoOnly.body.data.aeoReport.scoreBreakdown.find(
        (d) => d.dimension === "citation_readiness"
      );
      assert.ok(citationEntry);
      assert.strictEqual(
        citationEntry.assessed,
        false,
        "AEO without FactCheck/Research must mark citation_readiness assessed:false"
      );
    });

    await test("6. S4-INT-01.1: Enforces per-user rate limit (429 + Retry-After) and ConcurrencyLimitError (429)", async () => {
      failOnOperation = "concurrency";
      const concRes = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-conc" },
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          forceNew: true,
        },
      });
      failOnOperation = null;
      assert.strictEqual(concRes.status, 429);

      const studioMax = AI_WORKLOAD_LIMITS.ai_content_studio.max;
      defaultRateLimitStore.reset();
      for (let i = 0; i < studioMax; i++) {
        await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
          token: rlToken,
          body: { enableResearch: "bad-bool" }, // Fast 400 still increments rate-limit bucket
        });
      }
      const rlRes = await httpJson(baseUrl, "POST", "/api/ai/content-studio/generate", {
        token: rlToken,
        body: { idea: SAMPLE_IDEA, contentBrief: SAMPLE_BRIEF },
      });
      assert.strictEqual(rlRes.status, 429);
      assert.ok(rlRes.headers["retry-after"]);
      defaultRateLimitStore.reset();
    });

    // =========================================================================
    //  PHASE 3 TESTS — S4-INT-01.2: AIJOB RESUME, FENCING & CANCELLATION
    // =========================================================================

    await test("7. S4-INT-01.2: Non-dispatchable AIJob fails explicitly with 422 JOB_NOT_DISPATCHABLE BEFORE claiming lease (never left stuck in processing)", async () => {
      const legacyJob = await AIJob.create({
        user: authorId,
        capability: "content_studio_article",
        workflowType: "content_generation",
        workflowInput: null, // Missing dispatch input!
        status: "failed",
        retryable: true,
        attempts: 1,
        maxAttempts: 3,
      });

      const res = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${legacyJob._id}/resume`, {
        token: authorToken,
      });
      assert.strictEqual(res.status, 422);
      assert.strictEqual(res.body.code, "JOB_NOT_DISPATCHABLE");

      const afterJob = aiJobs.get(String(legacyJob._id));
      assert.strictEqual(afterJob.status, "failed", "Non-dispatchable job must NOT transition to processing");
      assert.strictEqual(afterJob.attempts, 1, "Non-dispatchable job must NOT increment attempts");
      assert.ok(!afterJob.lockToken, "Non-dispatchable job must NOT acquire lockToken");
    });

    await test("8. S4-INT-01.2: Interrupted Sprint 4 workflow resumes via POST /ai/v1/jobs/:jobId/resume and completes remaining stages without repeating completed Research/Outline/Writer stages", async () => {
      Object.keys(callCounts).forEach((k) => { callCounts[k] = 0; });
      failOnOperation = "factCheck";

      // 1. Initial HTTP request fails transiently at fact_check AFTER research, outline, and writing are checkpointed
      const initialRes = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-resume-fc" },
          contentBrief: SAMPLE_BRIEF,
          enableResearch: true,
          enableFactCheck: true,
          enableAEO: true,
        },
      });
      assert.strictEqual(initialRes.status, 503);
      assert.strictEqual(callCounts.search, 1);
      assert.strictEqual(callCounts.outline, 1);
      assert.strictEqual(callCounts.writer, 1);
      assert.strictEqual(callCounts.factCheck, 0);

      // Locate failed job in store
      const failedJob = Array.from(aiJobs.values()).find(
        (j) => j.workflowInput?.idea?.id === "idea-resume-fc"
      );
      assert.ok(failedJob, "Retryable interrupted AIJob must be persisted");
      assert.strictEqual(failedJob.status, "pending", "Retryable transient failure on attempt 1/3 re-queues to pending");
      assert.strictEqual(failedJob.currentStage, "writing");
      assert.strictEqual(failedJob.retryable, true);

      // Non-owner cannot resume or view job
      const forbiddenStatus = await httpJson(baseUrl, "GET", `/ai/v1/jobs/${failedJob._id}`, {
        token: otherToken,
      });
      assert.strictEqual(forbiddenStatus.status, 403);
      const forbiddenResume = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${failedJob._id}/resume`, {
        token: otherToken,
      });
      assert.strictEqual(forbiddenResume.status, 403);

      // 2. Clear transient fault and call POST /ai/v1/jobs/:jobId/resume
      failOnOperation = null;
      const resumeRes = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${failedJob._id}/resume`, {
        token: authorToken,
        body: { userId: String(otherUserId) }, // Spoofed body userId ignored
      });

      assert.strictEqual(resumeRes.status, 200, `Expected 200 on resume, got ${resumeRes.status}: ${resumeRes.raw}`);
      assert.strictEqual(resumeRes.body.status, "success");
      assert.strictEqual(resumeRes.body.job.status, "completed");
      assert.strictEqual(resumeRes.body.job.currentStage, "draft_ready");
      assert.strictEqual(resumeRes.body.data.published, false);
      assert.strictEqual(resumeRes.body.data.requiresHumanApproval, true);

      // ZERO repeated calls to completed stages!
      assert.strictEqual(callCounts.search, 1, "Research search must NOT repeat on resume");
      assert.strictEqual(callCounts.outline, 1, "Outline LLM call must NOT repeat on resume");
      assert.strictEqual(callCounts.writer, 1, "Writer LLM call must NOT repeat on resume");
      assert.strictEqual(callCounts.factCheck, 1, "FactCheck runs once on resume");
      assert.ok(resumeRes.body.data.researchReport);
      assert.ok(resumeRes.body.data.factCheckReport);
      assert.ok(resumeRes.body.data.aeoReport);

      // Completed job cannot be resumed again (409 JOB_COMPLETED)
      const secondResume = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${failedJob._id}/resume`, {
        token: authorToken,
      });
      assert.strictEqual(secondResume.status, 409);
      assert.strictEqual(secondResume.body.code, "JOB_COMPLETED");
    });

    await test("9. S4-INT-01.2: Stage-by-stage checkpoint recovery across every Sprint 4 stage (research, outline, writing, fact_check, aeo, draft_ready) + lease fencing", async () => {
      // Grab the completed checkpoint from test 8 to seed deterministic partial checkpoints at each stage
      const refJob = Array.from(aiJobs.values()).find(
        (j) => j.workflowInput?.idea?.id === "idea-resume-fc"
      );
      const fullCp = refJob.checkpoint;
      assert.ok(fullCp?.stages?.research && fullCp?.stages?.outline && fullCp?.stages?.writer && fullCp?.stages?.factCheck && fullCp?.stages?.aeo);

      const stagesToVerify = [
        {
          stage: "research",
          keep: ["research"],
          expectedCalls: { search: 0, outline: 1, writer: 1, factCheck: 1 },
        },
        {
          stage: "outline",
          keep: ["research", "outline"],
          expectedCalls: { search: 0, outline: 0, writer: 1, factCheck: 1 },
        },
        {
          stage: "writing",
          keep: ["research", "outline", "writer"],
          expectedCalls: { search: 0, outline: 0, writer: 0, factCheck: 1 },
        },
        {
          stage: "fact_check",
          keep: ["research", "outline", "writer", "factCheck"],
          expectedCalls: { search: 0, outline: 0, writer: 0, factCheck: 0 },
        },
        {
          stage: "aeo",
          keep: ["research", "outline", "writer", "factCheck", "aeo"],
          expectedCalls: { search: 0, outline: 0, writer: 0, factCheck: 0 },
        },
      ];

      for (const spec of stagesToVerify) {
        Object.keys(callCounts).forEach((k) => { callCounts[k] = 0; });
        const partialStages = {};
        for (const k of spec.keep) partialStages[k] = fullCp.stages[k];

        // Also test expired-lease recovery when status is stuck in "processing"
        const isExpiredLeaseCase = spec.stage === "fact_check";
        const seeded = await AIJob.create({
          user: authorId,
          capability: "content_studio_article",
          workflowType: "content_generation",
          workflowInput: {
            idea: { ...SAMPLE_IDEA, id: `idea-stage-${spec.stage}` },
            contentBrief: SAMPLE_BRIEF,
            enableResearch: true,
            enableFactCheck: true,
            enableAEO: true,
            locale: "en",
          },
          status: isExpiredLeaseCase ? "processing" : "failed",
          retryable: true,
          attempts: 1,
          maxAttempts: 3,
          currentStage: spec.stage,
          checkpointVersion: CHECKPOINT_SCHEMA_VERSION,
          checkpointSeq: spec.keep.length,
          ...(isExpiredLeaseCase
            ? {
                lockedBy: "crashed_worker_1",
                lockToken: "expired_token_1",
                lockedAt: new Date(Date.now() - 10 * 60_000),
              }
            : {}),
          checkpoint: {
            ...fullCp,
            checkpointVersion: CHECKPOINT_SCHEMA_VERSION,
            workflowType: "content_generation",
            stage: spec.stage,
            completedStages: spec.stage === "fact_check"
              ? ["research", "outline", "writing", "fact_check"]
              : spec.stage === "aeo"
                ? ["research", "outline", "writing", "fact_check", "aeo"]
                : spec.stage === "writing"
                  ? ["research", "outline", "writing"]
                  : spec.keep,
            checkpointSeq: spec.keep.length,
            updatedAt: new Date().toISOString(),
            stages: partialStages,
          },
        });

        const res = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${seeded._id}/resume`, {
          token: authorToken,
        });
        assert.strictEqual(res.status, 200, `Stage ${spec.stage} resume failed: ${res.raw}`);
        assert.strictEqual(res.body.job.status, "completed");
        assert.strictEqual(callCounts.search, spec.expectedCalls.search, `Stage ${spec.stage} search count`);
        assert.strictEqual(callCounts.outline, spec.expectedCalls.outline, `Stage ${spec.stage} outline count`);
        assert.strictEqual(callCounts.writer, spec.expectedCalls.writer, `Stage ${spec.stage} writer count`);
        assert.strictEqual(callCounts.factCheck, spec.expectedCalls.factCheck, `Stage ${spec.stage} factCheck count`);
        assert.ok(res.body.data.researchReport && res.body.data.factCheckReport && res.body.data.aeoReport);
      }

      // Concurrent active lease rejection (409 JOB_ALREADY_CLAIMED) + Stale lockToken/checkpointSeq fencing
      const cpService = new WorkflowCheckpointService(AIJob);
      const activeJob = await AIJob.create({
        user: authorId,
        capability: "content_studio_article",
        workflowType: "content_generation",
        workflowInput: refJob.workflowInput,
        status: "pending",
        retryable: true,
        attempts: 0,
        maxAttempts: 3,
      });
      const claimed = await cpService.claimJobForExecution(String(activeJob._id), "worker_primary");
      assert.ok(claimed);

      const concurrentResume = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${activeJob._id}/resume`, {
        token: authorToken,
      });
      assert.strictEqual(concurrentResume.status, 409);
      assert.strictEqual(concurrentResume.body.code, "JOB_ALREADY_CLAIMED");

      // Stale lockToken and stale checkpointSeq rejected
      await assert.rejects(
        () =>
          cpService.saveStageCheckpoint(
            { ...claimed.lease, lockToken: "stale_wrong_lock_token" },
            {
              workflowType: "content_generation",
              stage: "outline",
              completedStages: ["outline"],
              meta: fullCp.meta,
              stages: { outline: SAMPLE_OUTLINE },
            }
          ),
        (err) => err instanceof StaleWorkerError && err.status === 409
      );
      await assert.rejects(
        () =>
          cpService.saveStageCheckpoint(
            { ...claimed.lease, expectedSeq: 99 },
            {
              workflowType: "content_generation",
              stage: "outline",
              completedStages: ["outline"],
              meta: fullCp.meta,
              stages: { outline: SAMPLE_OUTLINE },
            }
          ),
        (err) => err instanceof StaleWorkerError && err.status === 409
      );

      // Permanent failure (retryable: false) rejected with 409 JOB_NOT_RECOVERABLE
      const permFailed = await AIJob.create({
        user: authorId,
        capability: "content_studio_article",
        workflowType: "content_generation",
        workflowInput: refJob.workflowInput,
        status: "failed",
        retryable: false,
        attempts: 1,
        maxAttempts: 3,
      });
      const permRes = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${permFailed._id}/resume`, {
        token: authorToken,
      });
      assert.strictEqual(permRes.status, 409);
      assert.strictEqual(permRes.body.code, "JOB_NOT_RECOVERABLE");
    });

    await test("10. S4-INT-01.2: POST /ai/v1/jobs/:jobId/cancel aborts active in-process execution signal and prevents subsequent resume", async () => {
      failOnOperation = "slowWriter";
      const inFlightPromise = httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-live-cancel" },
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
        },
      });

      // Wait until job is created and actively running in WorkflowJobProcessor
      let runningJob = null;
      for (let i = 0; i < 40; i++) {
        runningJob = Array.from(aiJobs.values()).find(
          (j) => j.workflowInput?.idea?.id === "idea-live-cancel" && j.status === "processing"
        );
        if (runningJob && workflowJobProcessor.isActivelyRunningInProcess(String(runningJob._id))) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(runningJob, "In-flight job must be actively processing");

      const cancelRes = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${runningJob._id}/cancel`, {
        token: authorToken,
      });
      assert.strictEqual(cancelRes.status, 200);
      assert.strictEqual(cancelRes.body.job.status, "cancelled");

      failOnOperation = null;
      if (slowWriterResolve) slowWriterResolve();
      await inFlightPromise;

      const finalCancelled = aiJobs.get(String(runningJob._id));
      assert.strictEqual(finalCancelled.status, "cancelled");

      const resumeCancelled = await httpJson(baseUrl, "POST", `/ai/v1/jobs/${runningJob._id}/resume`, {
        token: authorToken,
      });
      assert.strictEqual(resumeCancelled.status, 409);
      assert.strictEqual(resumeCancelled.body.code, "JOB_CANCELLED");
    });

    // =========================================================================
    //  PHASE 4 & 6 TESTS — S4-INT-01.3: POST.AICONTEXT PERSISTENCE, REOPEN,
    //  AUTOSAVE, PUBLIC ISOLATION & HUMAN APPROVAL E2E
    // =========================================================================

    await test("11. S4-INT-01.3: sanitizeAiContext validates Sprint 4 reports strictly, enforces reviewRequired, compacts source excerpts safely, rejects >64KB, and preserves legacy aiContext", async () => {
      const refJob = Array.from(aiJobs.values()).find(
        (j) => j.workflowInput?.idea?.id === "idea-resume-fc"
      );
      const validResearch = refJob.checkpoint.stages.research;
      const validFactCheck = refJob.checkpoint.stages.factCheck;
      const validAeo = refJob.checkpoint.stages.aeo;

      // Legacy aiContext without Sprint 4 reports remains 100% compatible
      const legacy = sanitizeAiContext({
        plannerOutput: { source: "content-studio", topic: "PostgreSQL" },
        writerOutput: { wordCount: 420, estimatedReadingTime: 2 },
      });
      assert.strictEqual(legacy.researchReport, undefined);
      assert.strictEqual(legacy.reviewRequired, undefined);

      // Valid Sprint 4 reports pass authoritative validators & enforce reviewRequired=true when factCheckReport.reviewRequired=true
      const sanitized = sanitizeAiContext({
        plannerOutput: { source: "content-studio", topic: "PostgreSQL" },
        researchReport: validResearch,
        factCheckReport: validFactCheck,
        aeoReport: validAeo,
        reviewRequired: false, // Attempt to clear reviewRequired when factCheck requires review -> overridden to true!
      });
      assert.ok(validateResearchReport(sanitized.researchReport));
      assert.ok(factCheckValidationService.validateReport(sanitized.factCheckReport));
      assert.ok(validateAEOReport(sanitized.aeoReport));
      assert.strictEqual(sanitized.reviewRequired, true);

      // Invalid reports or non-boolean reviewRequired throw 400 BadRequestException (never silently dropped)
      assert.throws(
        () => sanitizeAiContext({ researchReport: { schemaVersion: "9.9", bogus: true } }),
        (err) => err.status === 400
      );
      assert.throws(
        () => sanitizeAiContext({ factCheckReport: { schemaVersion: "1.0", overallStatus: "bogus" } }),
        (err) => err.status === 400
      );
      assert.throws(
        () => sanitizeAiContext({ aeoReport: { schemaVersion: "1.0", overallScore: 999 } }),
        (err) => err.status === 400
      );
      assert.throws(
        () => sanitizeAiContext({ reviewRequired: "yes" }),
        (err) => err.status === 400
      );
      // Top-level unknown keys are stripped by allowlist; forbidden sensitive keys inside reports throw 400
      const strippedTopLevel = sanitizeAiContext({ researchReport: validResearch, apiKey: "secret" });
      assert.strictEqual(strippedTopLevel.apiKey, undefined);
      assert.throws(
        () => sanitizeAiContext({ researchReport: { ...validResearch, apiKey: "secret" } }),
        (err) => err.status === 400
      );

      // (a) Verbose plannerOutput >64KB compacts safely while preserving Sprint 4 reports intact
      const hugePlannerSections = Array.from({ length: 25 }, (_, idx) => ({
        idx,
        detail: "x".repeat(3000),
      }));
      const compacted = sanitizeAiContext({
        plannerOutput: { source: "content-studio", topic: "PostgreSQL", sections: hugePlannerSections },
        factCheckReport: validFactCheck,
      });
      assert.ok(compacted.factCheckReport, "Compaction must preserve factCheckReport intact");
      assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= 65536);

      // (b) Irreducible >64KB combined Sprint 4 reports rejected with 400 rather than silently dropping any report
      const largeResearch = {
        ...validResearch,
        findings: Array.from({ length: 20 }, (_, i) => ({
          findingId: `fnd_${i + 1}`,
          statement: `${"PostgreSQL logical decoding slot replication invariant ".repeat(14)}${i}`,
          sourceIds: ["src_1"],
          evidenceSummary: "E".repeat(950),
          classification: "supported",
          evidenceSnippet: "S".repeat(480),
        })),
      };
      const largeFactCheck = {
        ...validFactCheck,
        counts: { total: 28, supported: 28, contradicted: 0, insufficient_evidence: 0, conflicting: 0, not_verifiable: 0 },
        claims: Array.from({ length: 28 }, (_, i) => ({
          claimId: `clm_${i + 1}`,
          claimText: `${"Verified PostgreSQL 16 replication claim statement ".repeat(10)}${i}`,
          category: "technical_spec",
          classification: "supported",
          sourceIds: ["src_1"],
          evidenceExplanation: "V".repeat(560),
          uncertaintyNote: "U".repeat(360),
        })),
      };
      assert.throws(
        () =>
          sanitizeAiContext({
            researchReport: largeResearch,
            factCheckReport: largeFactCheck,
            aeoReport: validAeo,
          }),
        (err) => err.status === 400 && /65536/.test(err.message)
      );
    });

    await test("12. Full Sprint 4 E2E Lifecycle: HTTP Generate -> Post Create (Draft) -> Reopen in Editor -> Autosave Edit -> Public Isolation -> Explicit Human Publish", async () => {
      const genRes = await httpJson(baseUrl, "POST", "/ai/v1/content-studio/generate", {
        token: authorToken,
        body: {
          idea: { ...SAMPLE_IDEA, id: "idea-full-e2e-post" },
          contentBrief: SAMPLE_BRIEF,
          outline: SAMPLE_OUTLINE,
          enableResearch: true,
          enableFactCheck: true,
          enableAEO: true,
          language: "en",
        },
      });
      assert.strictEqual(genRes.status, 200);
      const generated = genRes.data || genRes.body.data;

      // 1. Persist draft via PostService.addPost (mirroring POST /post/create)
      const createdPost = await postService.addPost({
        title: generated.title,
        content: generated.html || "<h2>Logical Replication</h2><p>Initial rich HTML draft.</p>",
        markdown: generated.markdown,
        blocks: generated.blocks,
        contentVersion: "blocks-v1",
        description: generated.description,
        category: String(categoryId),
        tags: ["PostgreSQL", "Replication"],
        author: authorId,
        locale: "en",
        aiContext: {
          plannerOutput: { source: "content-studio", topic: "PostgreSQL Logical Replication" },
          writerOutput: { wordCount: 220, estimatedReadingTime: generated.estimatedReadingTime },
          researchReport: generated.researchReport,
          factCheckReport: generated.factCheckReport,
          aeoReport: generated.aeoReport,
          reviewRequired: generated.reviewRequired,
        },
      });

      assert.strictEqual(createdPost.published, false, "Draft must remain published:false");
      assert.strictEqual(posts.size >= 1, true);

      // 2. Reopen draft in Editor via getPostToEdit — all 3 Sprint 4 reports & reviewRequired restored intact!
      const reopened = await postService.getPostToEdit(String(createdPost._id), "en");
      assert.ok(reopened);
      assert.strictEqual(reopened.published, false);
      assert.ok(reopened.aiContext?.researchReport, "Reopened draft must preserve researchReport");
      assert.ok(reopened.aiContext?.factCheckReport, "Reopened draft must preserve factCheckReport");
      assert.ok(reopened.aiContext?.aeoReport, "Reopened draft must preserve aeoReport");
      assert.strictEqual(reopened.aiContext?.reviewRequired, true);

      // 3. Autosave human edit in TipTap Editor (updating rich HTML while preserving Sprint 4 reports)
      const editedHtml =
        "<h2>How Logical Replication Decodes WAL Segments</h2><p>Author verified sequence sync steps for PostgreSQL 16.</p>";
      await postService.updatePost(
        String(createdPost._id),
        {
          title: reopened.title,
          content: editedHtml,
          aiContext: reopened.aiContext,
          locale: "en",
        },
        authorId
      );

      const afterAutosave = await postService.getPostToEdit(String(createdPost._id), "en");
      assert.ok(afterAutosave.content.includes("Author verified sequence sync steps"));
      assert.strictEqual(afterAutosave.published, false, "Autosave must never publish draft");
      assert.ok(afterAutosave.aiContext?.researchReport);
      assert.ok(afterAutosave.aiContext?.factCheckReport);
      assert.ok(afterAutosave.aiContext?.aeoReport);

      // 4. While unpublished, public endpoints return null
      const draftPublicById = await postService.getPublicPostById(String(createdPost._id), "en");
      const draftPublicBySlug = await postService.getPostBySlug(afterAutosave.slug, "en");
      assert.strictEqual(draftPublicById, null);
      assert.strictEqual(draftPublicBySlug, null);

      // 5. Explicit human approval publishes the post, AND public responses STILL strip all aiContext!
      await postService.publicPost(
        String(createdPost._id),
        {
          description: "Verified PostgreSQL 16 logical replication guide.",
          category: String(categoryId),
          locale: "en",
        },
        authorId
      );

      const publicById = await postService.getPublicPostById(String(createdPost._id), "en");
      const publicBySlug = await postService.getPostBySlug(afterAutosave.slug, "en");
      assert.ok(publicById, "Published post must be readable on getPublicPostById");
      assert.ok(publicBySlug, "Published post must be readable on getPostBySlug");
      assert.strictEqual(publicById.published, true);
      assert.strictEqual(publicById.aiContext, undefined, "Public getPublicPostById MUST strip aiContext");
      assert.strictEqual(publicById.translation?.aiContext, undefined, "Public translation MUST strip aiContext");
      assert.strictEqual(publicBySlug.aiContext, undefined, "Public getPostBySlug MUST strip aiContext");
      assert.strictEqual(publicBySlug.translation?.aiContext, undefined, "Public slug translation MUST strip aiContext");

      const serialized = serializePublicPost(afterAutosave);
      assert.strictEqual(serialized.aiContext, undefined);
      assert.strictEqual(serialized.translation?.aiContext, undefined);
    });
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    for (let i = originals.length - 1; i >= 0; i--) {
      const [target, key, orig] = originals[i];
      target[key] = orig;
    }
    if (origGeminiProvider && origGeminiProvider.id) {
      providerRegistry.register(origGeminiProvider, false);
    }
    if (origDefaultProvider && origDefaultProvider.id) {
      providerRegistry.register(origDefaultProvider, true);
    }
    if (origSearchProvider) {
      webSearchProviderRegistry.register(origSearchProvider, true);
    }
    defaultRateLimitStore.reset();
    if (ORIGINAL_SECRET_KEY === undefined) delete process.env.SECRET_KEY;
    else process.env.SECRET_KEY = ORIGINAL_SECRET_KEY;
    if (ORIGINAL_GEMINI_KEY !== undefined) process.env.GEMINI_API_KEY = ORIGINAL_GEMINI_KEY;
    if (ORIGINAL_GOOGLE_KEY !== undefined) process.env.GOOGLE_API_KEY = ORIGINAL_GOOGLE_KEY;
  }

  console.log(`\n=========================================================================`);
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  console.log(`=========================================================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("Unhandled test runner failure:", err);
  process.exit(1);
});
