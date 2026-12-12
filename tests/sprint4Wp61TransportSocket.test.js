/**
 * Sprint 4 WP6.1 Remediation — Real Socket HTTP, HTTPS/TLS & Stream Lifecycle Tests
 *
 * Uses REAL local `http.createServer` and `https.createServer` sockets (ZERO mocked
 * `httpRequest`) against an unresolvable fake hostname (`safe-origin.example`) pinned
 * strictly to `127.0.0.1` via `defaultPinnedHttpRequest` & `createPinnedLookup`.
 *
 * Run:
 *   node -r ts-node/register tests/sprint4Wp61TransportSocket.test.js
 */

const assert = require("assert");
const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const {
  createPinnedLookup,
  defaultPinnedHttpRequest,
  SafeWebFetchError,
} = require("../ai/research");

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
    console.error("    ", err && err.stack ? err.stack : err);
  }
}

function generateTestCert(hostname) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openidear-wp61-tls-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname}`,
    ],
    { stdio: "ignore" }
  );
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);
  fs.rmSync(dir, { recursive: true, force: true });
  return { key, cert };
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function run() {
  console.log("=========================================================================");
  console.log(`  SPRINT 4 WP6.1 REAL SOCKET TRANSPORT SUITE (Node ${process.version})`);
  console.log("=========================================================================");

  // ── 1. createPinnedLookup callback signatures ─────────────────────────────

  await test("1. createPinnedLookup handles (host, cb), (host, opts, cb), opts.all===true, and fails closed on invalid IP", async () => {
    const lookup = createPinnedLookup("93.184.216.34", 4);

    // 2-arg (host, cb)
    const r1 = await new Promise((res, rej) =>
      lookup("ignored.example", (err, addr, fam) => (err ? rej(err) : res({ addr, fam })))
    );
    assert.deepStrictEqual(r1, { addr: "93.184.216.34", fam: 4 });

    // 3-arg with all: true (Node 20+ autoSelectFamily)
    const r2 = await new Promise((res, rej) =>
      lookup("ignored.example", { all: true, hints: 1024 }, (err, list) => (err ? rej(err) : res(list)))
    );
    assert.deepStrictEqual(r2, [{ address: "93.184.216.34", family: 4 }]);

    // Invalid pinned IP fails closed
    const badLookup = createPinnedLookup("not-an-ip", 4);
    await assert.rejects(
      () => new Promise((res, rej) => badLookup("ignored.example", { all: true }, (err, v) => (err ? rej(err) : res(v)))),
      (err) => err.code === "ERR_INVALID_IP_ADDRESS"
    );
  });

  // ── 2. Real HTTP socket IP pinning (zero DNS lookup for fake domain) ──────

  await test("2. Real HTTP socket connects to pinnedIp for unresolvable hostname, preserves Host header, and rejects invalid pinnedIp", async () => {
    let observedHost = null;
    let observedAcceptEncoding = null;
    const server = http.createServer((req, res) => {
      observedHost = req.headers.host;
      observedAcceptEncoding = req.headers["accept-encoding"];
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><title>Real Socket</title><body><p>Pinned OK</p></body></html>");
    });

    const port = await listenServer(server);
    try {
      const target = new URL(`http://safe-origin.example:${port}/article`);
      const res = await defaultPinnedHttpRequest({
        url: target,
        pinnedIp: "127.0.0.1",
        family: 4,
        connectTimeoutMs: 3000,
        totalTimeoutMs: 5000,
        maxBytes: 1024 * 1024,
      });

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(observedHost, `safe-origin.example:${port}`);
      assert.strictEqual(observedAcceptEncoding, "identity");
      assert.ok(res.body.toString("utf8").includes("Pinned OK"));

      // Invalid pinnedIp fails closed before socket open
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: target,
            pinnedIp: "bad-ip",
            family: 4,
            connectTimeoutMs: 1000,
            totalTimeoutMs: 2000,
            maxBytes: 1024,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "PROHIBITED_IP"
      );
    } finally {
      await closeServer(server);
    }
  });

  // ── 3. Real HTTPS socket TLS SNI & Certificate Hostname Verification ──────

  await test("3. Real HTTPS socket pins TCP IP, sends original hostname as TLS SNI, succeeds with trusted CA, rejects untrusted CA & hostname mismatch", async () => {
    const { key, cert } = generateTestCert("safe-origin.example");
    let observedSni = null;

    const server = https.createServer({ key, cert }, (req, res) => {
      observedSni = req.socket.servername;
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<p>TLS Verified</p>");
    });

    const port = await listenServer(server);
    try {
      // A. Valid hostname + explicitly trusted test CA -> succeeds
      const okRes = await defaultPinnedHttpRequest({
        url: new URL(`https://safe-origin.example:${port}/secure`),
        pinnedIp: "127.0.0.1",
        family: 4,
        connectTimeoutMs: 3000,
        totalTimeoutMs: 5000,
        maxBytes: 64 * 1024,
        ca: cert,
      });
      assert.strictEqual(okRes.statusCode, 200);
      assert.strictEqual(observedSni, "safe-origin.example", "TLS SNI must match original hostname");
      assert.ok(okRes.body.toString("utf8").includes("TLS Verified"));

      // B. Untrusted CA (rejectUnauthorized remains enabled) -> fails
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: new URL(`https://safe-origin.example:${port}/secure`),
            pinnedIp: "127.0.0.1",
            family: 4,
            connectTimeoutMs: 3000,
            totalTimeoutMs: 5000,
            maxBytes: 64 * 1024,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "NETWORK_ERROR"
      );

      // C. Hostname mismatch (cert is for safe-origin.example, URL is wrong-host.example) -> fails
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: new URL(`https://wrong-host.example:${port}/secure`),
            pinnedIp: "127.0.0.1",
            family: 4,
            connectTimeoutMs: 3000,
            totalTimeoutMs: 5000,
            maxBytes: 64 * 1024,
            ca: cert,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "NETWORK_ERROR"
      );
    } finally {
      await closeServer(server);
    }
  });

  // ── 4. Real Stream Overflow (Ignoring Spoofed Content-Length) ─────────────

  await test("4. Real streaming response exceeding maxBytes terminates socket mid-stream and server observes socket closure", async () => {
    let serverSocketClosed = false;
    let closeResolve;
    const serverClosedPromise = new Promise((r) => {
      closeResolve = r;
    });

    const server = http.createServer((req, res) => {
      req.socket.on("close", () => {
        serverSocketClosed = true;
        closeResolve();
      });
      // Chunked transfer with no Content-Length streaming 256 KB when limit is 8 KB
      res.writeHead(200, { "Content-Type": "text/plain" });
      const chunk = Buffer.alloc(4096, "x");
      let sent = 0;
      const interval = setInterval(() => {
        if (res.destroyed || sent >= 64) {
          clearInterval(interval);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(chunk);
        sent++;
      }, 5);
    });

    const port = await listenServer(server);
    try {
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: new URL(`http://safe-origin.example:${port}/stream`),
            pinnedIp: "127.0.0.1",
            family: 4,
            connectTimeoutMs: 3000,
            totalTimeoutMs: 5000,
            maxBytes: 8192,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "RESPONSE_TOO_LARGE"
      );
      await Promise.race([serverClosedPromise, new Promise((r) => setTimeout(r, 500))]);
      assert.strictEqual(serverSocketClosed, true, "Server must observe socket closure on overflow");
    } finally {
      await closeServer(server);
    }
  });

  // ── 5. Real Content-Encoding Rejection & 3xx Short-Circuit ────────────────

  await test("5. Real HTTP server returning Content-Encoding: gzip is rejected; 302 redirect short-circuits without buffering body", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/gzip") {
        res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip" });
        res.end(Buffer.from("fake-gzip-bytes"));
        return;
      }
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "https://safe-origin.example/final", "Content-Type": "text/html" });
        res.write(Buffer.alloc(65536, "r"));
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const port = await listenServer(server);
    try {
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: new URL(`http://safe-origin.example:${port}/gzip`),
            pinnedIp: "127.0.0.1",
            family: 4,
            connectTimeoutMs: 3000,
            totalTimeoutMs: 5000,
            maxBytes: 65536,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "UNSUPPORTED_CONTENT_ENCODING"
      );

      const redir = await defaultPinnedHttpRequest({
        url: new URL(`http://safe-origin.example:${port}/redirect`),
        pinnedIp: "127.0.0.1",
        family: 4,
        connectTimeoutMs: 3000,
        totalTimeoutMs: 5000,
        maxBytes: 65536,
      });
      assert.strictEqual(redir.statusCode, 302);
      assert.strictEqual(redir.headers.location, "https://safe-origin.example/final");
      assert.strictEqual(redir.body.length, 0, "3xx redirect body must not be buffered");
    } finally {
      await closeServer(server);
    }
  });

  // ── 6. Real Timeout & Mid-Stream AbortSignal Destruction ──────────────────

  await test("6. Real timeout and mid-stream AbortSignal destroy client socket and server observes connection close", async () => {
    let closedCount = 0;
    const server = http.createServer((req, res) => {
      req.socket.on("close", () => {
        closedCount++;
      });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("first-chunk");
      // Intentionally stall without calling res.end()
    });

    const port = await listenServer(server);
    try {
      // A. Total request timeout
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: new URL(`http://safe-origin.example:${port}/stall-timeout`),
            pinnedIp: "127.0.0.1",
            family: 4,
            connectTimeoutMs: 2000,
            totalTimeoutMs: 120,
            maxBytes: 65536,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "TIMEOUT"
      );

      // B. Mid-stream AbortSignal
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await assert.rejects(
        () =>
          defaultPinnedHttpRequest({
            url: new URL(`http://safe-origin.example:${port}/stall-abort`),
            pinnedIp: "127.0.0.1",
            family: 4,
            connectTimeoutMs: 2000,
            totalTimeoutMs: 5000,
            maxBytes: 65536,
            signal: ac.signal,
          }),
        (err) => err instanceof SafeWebFetchError && err.code === "CANCELLED"
      );

      await new Promise((r) => setTimeout(r, 100));
      assert.ok(closedCount >= 2, `Expected server to observe >=2 closed sockets, got ${closedCount}`);
    } finally {
      await closeServer(server);
    }
  });

  console.log("=========================================================================");
  console.log(`  SPRINT 4 WP6.1 REAL SOCKET SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log("=========================================================================");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
