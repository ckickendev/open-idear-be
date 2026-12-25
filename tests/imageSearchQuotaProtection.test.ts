// Run: npx tsx tests/imageSearchQuotaProtection.test.ts
// Offline: global.fetch is stubbed, no provider quota is spent.
export {}; // module scope, so names do not clash with other test files
const assert = require("assert");
const { OpenverseProvider } = require("../services/imageSearch/openverse.provider");
const { ProviderResultCache } = require("../services/imageSearch/providerResultCache");
const { ImageSearchService } = require("../services/imageSearch.service");

const realFetch = global.fetch;
const realWarn = console.warn;
const realNow = Date.now;
let failed = 0;

async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ✗ ${name}: ${err?.message}`);
  } finally {
    global.fetch = realFetch;
    console.warn = realWarn;
    Date.now = realNow;
  }
}

const image = (id: string) => ({ id, url: `https://example.com/${id}.jpg`, title: id });

/** Runs a 429 with the given Retry-After and checks calls resume only after expectedMs. */
async function checkCooldown(retryAfter: string | null, expectedMs: number) {
  let calls = 0;
  let now = 1_800_000_000_000;
  Date.now = () => now;
  console.warn = () => {};
  global.fetch = (async () => {
    calls++;
    return new Response("", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });
  }) as any;
  const provider = new OpenverseProvider();
  await provider.searchImages({ query: "cpu" });
  now += expectedMs - 1;
  await provider.searchImages({ query: "cpu" });
  assert.strictEqual(calls, 1, "must not call while paused");
  now += 1;
  await provider.searchImages({ query: "cpu" });
  assert.strictEqual(calls, 2, "must call again after the pause");
}

(async () => {
  await test("Openverse pauses for Retry-After seconds", () => checkCooldown("120", 120_000));
  await test("Openverse pauses 1h without Retry-After", () => checkCooldown(null, 3_600_000));
  await test("Openverse supports Retry-After dates", () =>
    checkCooldown(new Date(1_800_000_060_000).toUTCString(), 60_000));
  await test("Openverse caps the pause at 24h", () => checkCooldown("999999", 86_400_000));

  await test("Parallel 429 responses log once", async () => {
    let warnings = 0;
    console.warn = () => { warnings++; };
    global.fetch = (async () => new Response("", { status: 429 })) as any;
    const provider = new OpenverseProvider();
    await Promise.all(["a", "b", "c"].map((query) => provider.searchImages({ query })));
    assert.strictEqual(warnings, 1);
  });

  await test("Cache expires after its TTL and never stores empty results", async () => {
    let now = 1000;
    Date.now = () => now;
    const cache = new ProviderResultCache(100);
    let calls = 0;
    const fetchOne = async () => { calls++; return [image("a")]; };
    await cache.getOrFetch("k", fetchOne);
    await cache.getOrFetch("k", fetchOne);
    assert.strictEqual(calls, 1);
    now += 100;
    await cache.getOrFetch("k", fetchOne);
    assert.strictEqual(calls, 2);

    let emptyCalls = 0;
    const fetchNone = async () => { emptyCalls++; return []; };
    await cache.getOrFetch("empty", fetchNone);
    await cache.getOrFetch("empty", fetchNone);
    assert.strictEqual(emptyCalls, 2);
  });

  await test("Cache evicts the least recently used entry", async () => {
    const cache = new ProviderResultCache(60_000, 2);
    const calls: string[] = [];
    const get = (k: string) => cache.getOrFetch(k, async () => { calls.push(k); return [image(k)]; });
    for (const k of ["a", "b", "a", "c", "a", "b"]) await get(k);
    assert.deepStrictEqual(calls, ["a", "b", "c", "b"]);
  });

  await test("Service reuses results for the same query, not for another page", async () => {
    const service = new ImageSearchService();
    let calls = 0;
    service.externalProviders = [{
      name: "openverse",
      searchImages: async () => { calls++; return [image("a"), image("b")]; },
    }];
    const first = await service.searchImages({ query: "Mechanical Keyboard" });
    const second = await service.searchImages({ query: "mechanical keyboard" });
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(second, first);
    await service.searchImages({ query: "mechanical keyboard", page: 2 });
    assert.strictEqual(calls, 2);
  });

  console.log(failed ? `${failed} FAILED` : "ALL PASSED");
  process.exit(failed ? 1 : 0);
})();
