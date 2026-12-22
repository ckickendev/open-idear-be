# OpenIdear Backend — Dual-Backend Deployment & Operations Guide
## Home Server (Primary) + Render (Backup)

---

## 1. Architecture Overview

OpenIdear runs an **Active-Standby / Dual-Backend** architecture where two independent deployments of the exact same `open-idear-be` source revision share a single MongoDB Atlas database (`test`):

| Component | Role | Runtime Environment | Network Binding | Background Workers |
|---|---|---|---|---|
| **Home Server** | **Primary** (`INSTANCE_ROLE=primary`) | Windows Home Server (WinSW v2.12.0) | `127.0.0.1:5001` (via Cloudflare Tunnel) | **Enabled** (`ENABLE_BACKGROUND_WORKERS=true`) |
| **Render** | **Backup** (`INSTANCE_ROLE=backup`) | Render Web Service (`<RENDER_SERVICE_URL>`) | `0.0.0.0:$PORT` | **Disabled** (`ENABLE_BACKGROUND_WORKERS=false`) |
| **MongoDB Atlas** | Shared Persistence & Distributed Locks | Managed Cloud Replica Set | TLS (`27017`) | Database **`test`** (unchanged) |
| **Frontend** | Production Web App | Vercel | HTTPS | Calls `https://api.openidear.xyz` |

```mermaid
flowchart TB
    Users["Users & Vercel Frontend"] --> Edge["api.openidear.xyz (Edge / Failover Routing)"]
    Webhooks["PayOS & Bunny Stream Webhooks"] --> Edge

    Edge -->|"Primary Origin (Normal)"| Tunnel["Cloudflare Tunnel (Windows Service)"]
    Tunnel -->|"http://127.0.0.1:5001"| HomeAPI["Home Server Backend (INSTANCE_ROLE=primary, Workers=true)"]

    Edge -.->|"Failover Origin (When Primary Unhealthy)"| RenderAPI["Render Backup Backend (<RENDER_SERVICE_URL>, INSTANCE_ROLE=backup, Workers=false)"]

    HomeAPI <-->|"Mongoose Pool (maxPoolSize: 10)"| Atlas["MongoDB Atlas (Database: test)"]
    RenderAPI <-->|"Mongoose Pool (maxPoolSize: 10)"| Atlas
    HomeAPI <-->|"Distributed Lease (distributed_locks) & Job Fencing"| Atlas
```

### Core Design Principles
1. **Identical Codebase & Stateless API:** Both Home Server and Render run `node index.js` from the same Git release tag/commit. Either instance can serve any authenticated or public HTTP request without sticky sessions.
2. **Explicit Worker Governance + Database Coordination:** `INSTANCE_ROLE` and `ENABLE_BACKGROUND_WORKERS` explicitly control whether background workers start at boot. Because environment flags alone are not a distributed lock, exclusive tasks (`AIWorker` and scheduled shop reservation cleanup) also acquire expiring leases with monotonic fencing tokens in MongoDB (`distributed_locks` and `ai_jobs`).

---

## 2. Home Server Configuration (Primary)

- **Service Wrapper:** WinSW `v2.12.0` (`C:\HomeServer\applications\openidear\service\openidear-backend.exe` + `openidear-backend.xml`).
- **Working Directory:** `C:\HomeServer\applications\openidear\source\open-idear-be`.
- **Startup Command:** `"C:\Program Files\nodejs\node.exe" index.js`.
- **Log Directory:** `C:\HomeServer\applications\openidear\logs`.
- **Required Runtime Flags (set in `openidear-backend.xml`):**
  ```env
  NODE_ENV=production
  INSTANCE_ROLE=primary
  ENABLE_BACKGROUND_WORKERS=true
  HOST=127.0.0.1
  PORT=5001
  LOG_DIR=C:\HomeServer\applications\openidear\logs
  NO_COLOR=1
  ```
- **Cloudflare Tunnel Origin:** Must point `api.openidear.xyz` (or primary tunnel origin) to `http://127.0.0.1:5001`.

---

## 3. Render Configuration (Backup)

- **Service Type:** Render Web Service (`<RENDER_SERVICE_URL>` — placeholder until provisioned).
- **Build Command:** `npm ci` *(installs production dependencies including `ts-node` and `typescript`)*.
- **Start Command:** `npm start` *(executes `node index.js`)*.
- **Health Check Path:** `/health/ready` *(or `/health?format=json`)*.
- **Required Render Environment Overrides:**
  ```env
  NODE_ENV=production
  INSTANCE_ROLE=backup
  ENABLE_BACKGROUND_WORKERS=false
  HOST=0.0.0.0
  ```
  *(Note: Render automatically sets `PORT` and `RENDER=true`. `AppServer` binds `0.0.0.0:$PORT` automatically when `HOST=0.0.0.0` or `RENDER=true`.)*

### Render Cold-Start Impact Warning
- **Free / Spin-Down Plans:** If the Render service is hosted on a tier that spins down after 15 minutes of inactivity, the **first failover request** when Home Server goes offline can experience a **30–60+ second cold-start delay** (`ts-node` initialization + MongoDB TLS handshake), potentially causing initial edge failover timeouts (`502`/`504`) or PayOS webhook timeouts (mitigated by PayOS retries on non-2xx).
- **Operational Recommendation:** Either use an always-on Render Starter instance, or configure your external uptime/failover monitor to probe `<RENDER_SERVICE_URL>/ping` at an interval compatible with your Render plan and edge failover timeout thresholds.

---

## 4. Complete Environment-Variable Matrix

*(Zero secret values are stored in this document. Secret values must match where noted.)*

| Variable | Home Server (Primary) | Render (Backup) | Requirement & Notes |
|---|---|---|---|
| `NODE_ENV` | `production` | `production` | **Mandatory.** Enables fail-fast validation, prod rate limits, and `autoIndex=false`. |
| `INSTANCE_ROLE` | `primary` | `backup` | **Mandatory in prod.** Fails startup if missing or invalid. |
| `ENABLE_BACKGROUND_WORKERS` | `true` | `false` | **Mandatory in prod.** Strict `'true'`/`'false'`. `backup` + `true` is rejected at boot. |
| `HOST` | `127.0.0.1` | `0.0.0.0` | Loopback-only on Windows; all container interfaces on Render. |
| `PORT` | `5001` | *(Render `$PORT`)* | Render injects `$PORT` automatically. |
| `MONGO_URL` | Atlas SRV URI (`test`) | **Identical** Atlas SRV URI (`test`) | **Mandatory.** Must resolve to database **`test`** on both instances. |
| `SECRET_KEY` | Shared HS256 secret | **Identical** HS256 secret | **Mandatory.** Must match byte-for-byte so tokens work across failover. |
| `JWT_EXPIRED` | e.g. `1d` | **Identical** (e.g. `1d`) | **Mandatory in prod.** Consistent access token TTL. |
| `JWT_REFRESH_EXPIRED` | e.g. `7d` | **Identical** (e.g. `7d`) | **Mandatory in prod.** Consistent refresh token TTL. |
| `CORS_ALLOW_ORIGINS` | Production Vercel URL(s) | **Identical** Vercel URL(s) | **Mandatory.** Exact comma-separated HTTPS origins. |
| `ROOT_FRONTEND` | Production Vercel URL | **Identical** Vercel URL | **Mandatory in prod.** Used in auth emails and PayOS return/cancel redirects. |
| `WEBHOOK_SECRET` | Random secret | **Identical** value | Signs `POST {ROOT_FRONTEND}/api/revalidate`. Must also be set to the same value on Vercel. `ROOT_FRONTEND` must be the final URL (no redirect). If missing, published changes wait for the page cache to expire. |
| `BACKEND_URL` | `https://api.openidear.xyz` | `https://api.openidear.xyz` | **Mandatory in prod.** Use stable public domain `https://api.openidear.xyz` so generated URLs/callbacks never hardcode a transient instance host. |
| `LOG_DIR` | `C:\HomeServer\applications\openidear\logs` | `/tmp/logs` *(optional)* | Persistent on Home Server; ephemeral on Render (analytics persist in MongoDB `AIUsage`). |
| `GEMINI_API_KEY` | Production Gemini key | **Identical** Gemini key | Required for synchronous AI studio/writer/course APIs on both instances + `AIWorker` on Primary. |
| `CLOUDINARY_CLOUD_NAME` | Production value | **Identical** value | Required for media/AI image uploads on both instances. |
| `CLOUDINARY_API_KEY` | Production key | **Identical** key | Required for media/AI image uploads on both instances. |
| `CLOUDINARY_API_SECRET` | Production secret | **Identical** secret | Never expose. |
| `BUNNY_STREAM_LIBRARY_ID` | Production library ID | **Identical** library ID | Required for course video TUS uploads & playback tokens. |
| `BUNNY_STREAM_API_KEY` | Production API key | **Identical** API key | Never expose. |
| `BUNNY_STREAM_CDN_HOSTNAME` | Production CDN host | **Identical** CDN host | Signed HLS/thumbnail delivery. |
| `BUNNY_STREAM_TOKEN_KEY` | Production token key | **Identical** token key | Required for signed embed/HLS URLs across both instances. |
| `BUNNY_STREAM_WEBHOOK_SECRET`| Production HMAC secret | **Identical** HMAC secret | Authenticates `POST /media/bunny/webhook`. |
| `PAYOS_CLIENT_ID` | Production client ID | **Identical** client ID | Required for checkout creation & webhook verification on both instances. |
| `PAYOS_API_KEY` | Production API key | **Identical** API key | Never expose. |
| `PAYOS_CHECKSUM_KEY` | Production checksum key | **Identical** checksum key | Verifies `POST /payment/payos-webhook` signatures. |
| `ALLOW_DEMO_PAYMENT` | *(unset)* | *(unset)* | Local testing only: `true` lets demo checkout complete paid orders without money. Ignored when `NODE_ENV=production`. |
| `ADMIN_EMAIL_ADDRESS` | Production Gmail address | **Identical** Gmail address | Sender for registration & password-reset SMTP emails. |
| `PASSWORD` | Gmail App Password | **Identical** App Password | SMTP credential for `smtp.gmail.com:465`. |
| `SHOP_CRON_SECRET` | Shared cron secret | **Identical** cron secret | Guards `POST /shop/orders/admin/release-expired`. |
| `ANALYTICS_SALT` | Shared salt string | **Identical** salt string | Set explicitly on both so shop session hashes match across failover. |
| `RATE_LIMIT_MAX` | Optional (`1000`) | Optional (`1000`) | Per-instance 15-minute IP rate limit. |
| `UNSPLASH_ACCESS_KEY` / `PEXELS_API_KEY` / `PIXABAY_API_KEY` | Optional stock keys | **Identical** optional keys | Stock image search providers. |

---

## 5. Background Process Inventory & Execution Policy

| Process / Component | Startup Trigger | Uses MongoDB | Run on Home Server | Run on Render | Classification & Coordination Mechanism |
|---|---|---|---|---|---|
| **Express HTTP API Server** (`appServer.js`) | Boot (`app.startListening()`) | Yes (`test`) | **Yes** | **Yes** | **(1) API-critical.** Stateless HTTP handler on both instances. |
| **`AIWorker` Media Metadata Daemon** (`aiWorker.js`) | Boot *only if* `ENABLE_BACKGROUND_WORKERS=true` | Yes (`ai_jobs`, `media_assets`, `distributed_locks`) | **Yes** | **No** | **(2 & 4) Exclusive background worker.** Gated by `ENABLE_BACKGROUND_WORKERS` + coordinated via MongoDB `distributed_locks` (`worker:ai_media_metadata`, 60s TTL) + per-job fencing `lockToken`. |
| **Asset OCR Processing** (`ocr.services.ts`) | Sub-step inside `AIWorker._processJob()` | Yes (`media_assets`) | **Yes** (via `AIWorker`) | **No** | **(2) Worker sub-step.** Supports cooperative `AbortSignal` cancellation during shutdown. |
| **Shop Expired Reservation Cleanup** (`POST /shop/orders/admin/release-expired`) | External HTTP Cron (`x-cron-secret`) | Yes (`ShopOrder`, `shop_products`, `distributed_locks`) | **Yes** (via `api.openidear.xyz`) | **Yes** (safe on failover) | **(4) Coordinated scheduled task.** Wrapped in `distributedLockService.withExclusiveLock("cron:shop_release_expired", 60000)` + per-order atomic CAS `findOneAndUpdate`. |
| **On-Demand AI Workflows & Course Intelligence** (`ai.controller.js`, `aiJob.services.js`) | Inbound HTTP Request | Yes (`ai_jobs`, `posts`, `ai_usages`) | **Yes** | **Yes** | **(1) API-critical.** Deduplicated via SHA-256 `inputFingerprint` in `ai_jobs`. |
| **PayOS & Bunny Stream Webhooks** (`payment.controller.js`, `media.controller.js`) | Inbound HTTP Webhook (`api.openidear.xyz`) | Yes (`payments`, `enrollments`, `media`) | **Yes** | **Yes** | **(1) API-critical.** Atomic CAS state transitions + HMAC verification on both instances. |
| **Transactional SMTP Emails & Notifications** | Inbound HTTP Request | Yes (`notifications`, `users`) | **Yes** | **Yes** | **(1) API-critical.** Stateless per request. |
| **`PublishingScheduler`** (`ai/workflow/publishingScheduler.ts`) | Unused in-memory helper (no route/timer) | No (`Map`) | N/A | N/A | **(5) In-memory stub.** Not wired to routes; do not use for cross-instance scheduling without migrating state to MongoDB. |

---

## 6. MongoDB Shared-Database & Concurrency Safety

1. **Database Identity:** Both deployments connect to database **`test`** on the shared MongoDB Atlas cluster. Do **not** alter the database path segment.
2. **Zero Startup Index Conflicts:** When `NODE_ENV=production`, `AppServer.loadDatabase()` sets `autoIndex: false` and `autoCreate: false` on both Home Server and Render. Schema index additions or modifications must only be executed via reviewed maintenance scripts (`scripts/migrate_shop_indexes_v2.js`), never automatically on boot.
3. **Connection Pool Budget:** Each instance configures `maxPoolSize: 10`. With Home Server + Render running simultaneously, peak combined connections are `~20–24`, safely within standard Atlas M0/M2/M10 limits (500 connections).
4. **Distributed Locking & Stale-Worker Fencing:**
   - `distributed_locks` stores `{ _id, ownerId, instanceRole, fencingToken, acquiredAt, renewedAt, expiresAt }`.
   - `AIWorker` acquires/renews `worker:ai_media_metadata` (60s TTL). If Primary crashes hard, the lease expires automatically after 60s. On graceful shutdown (`SIGINT`/`SIGTERM`), `AIWorker.stop()` releases both any interrupted `ai_jobs` lease (resetting status to `"queued"` without incrementing `attempts`) and `worker:ai_media_metadata`.
   - Before `AIQueueService.completeJob()` or `failJob()` mutates `MediaAsset`, it executes an atomic `AIJob.findOneAndUpdate({ _id: jobId, status: "processing", lockedBy: workerId, lockToken })`. A paused/stale worker whose lease expired is rejected cleanly (`stale_worker_ownership_lost`).

---

## 7. JWT Compatibility Requirements

- **Algorithm & Secret:** Both instances sign and verify JWTs exclusively with `HS256` and `process.env.SECRET_KEY` (zero fallback secrets).
- **Stateless Validation:** `AuthMiddleware`, `AdminMiddleware`, `LoginMiddleware`, and `OptionalAuthMiddleware` verify the JWT signature and look up the active user in shared MongoDB (`User.findOne({ email })`).
- **Failover Continuity:** A user who logs in while routed to Home Server continues making authenticated requests and refreshing tokens seamlessly if traffic fails over to Render (and vice versa when Home Server recovers), provided `SECRET_KEY`, `JWT_EXPIRED`, and `JWT_REFRESH_EXPIRED` match on both environments.

---

## 8. Webhook Idempotency & Request Statelessness

### 8.1 PayOS Webhook (`POST /payment/payos-webhook`)
- **Webhook Target URL:** Configure PayOS to send webhooks to `https://api.openidear.xyz/payment/payos-webhook` (never directly to an instance IP/Render URL).
- **Atomic Exactly-Once Fulfillment:** `_processEnrollments()` performs an atomic Compare-And-Swap `Payment.findOneAndUpdate({ _id: paymentId, status: "pending" }, { $set: { status: "paid", ... } })` inside a MongoDB transaction, creates `Enrollment` documents (protected by `{ user: 1, course: 1 }` unique index), and increments `Course.studentsCount` **only** for newly created enrollments.
- **Concurrent / Duplicate Delivery:** Simultaneous webhook deliveries to Home Server and Render resolve cleanly: one commits enrollments, and the other returns `200 OK` (`{ success: true, alreadyProcessed: true }`), including when MongoDB surfaces `WriteConflict` or `E11000`.
- **Out-of-Order Failure Protection:** Non-`00` webhooks update `status: "failed"` only if `status === "pending"`, preventing late failure notifications from overwriting a `"paid"` order.
- **Transient Outage Retry:** Invalid signatures return `400`; transient `5xx` database/network errors return `503 Service Unavailable` (`retryable: true`) so PayOS retries delivery once failover completes.

### 8.2 Shared State, Local Filesystem & Non-Idempotent Request Caveats
- **Uploads (`multer.memoryStorage`):** Media, asset, and avatar uploads buffer in RAM and stream directly to **Cloudinary** or **Bunny Stream** (no local upload folder affinity).
- **Legacy Local Video Fallback (`public/videos` / `LOCAL_VIDEO_DIR`):** Only used if a lesson lacks a `bunnyVideoId`. Production courses should rely exclusively on **Bunny Stream** so video playback works identically on Render and Home Server.
- **In-Memory Caches & Rate Limiters (No Redis Required):**
  - `MemoryCache` (`utils/cache.js`) caches `hot_posts_*` for `3 minutes` per process. During simultaneous operation or right after failover, hot-post rankings on Render may lag behind Home Server edits by up to 3 minutes (benign eventual consistency).
  - `express-rate-limit` counters are process-local in memory (effective limit doubles only during the brief window of an active failover transition; Redis is unnecessary at current scale).
- **Non-Idempotent Client Retries (`POST` / `PATCH` / `DELETE`):**
  - `POST /shop/orders/inquiries` supports `x-idempotency-key` (SHA-256 payload hash verified in MongoDB).
  - `POST /media/bunny/upload` supports `idempotencyKey`.
  - Endpoints without client idempotency keys (e.g., `POST /comment`, `POST /post`, `POST /checkout/create`) **must not** be blindly auto-retried by frontend HTTP interceptors on ambiguous timeouts.

---

## 9. Health-Check Endpoints & Monitoring

| Endpoint | Purpose | DB Query? | Healthy Status | Unhealthy Status | Recommended Use |
|---|---|---|---|---|---|
| `GET /ping` / `GET /health/live` | **Liveness** | **None** | `200 OK` (`{ status: "alive" }`) | Timeout / Conn Refused | Local process liveness check |
| `GET /health?format=json` / `GET /api/health?format=json` / `GET /health/ready?format=json` | **Readiness & Dependency Health** | **Yes** (`admin().ping()` cached 5s, 2s timeout) | `200 OK` (`{ status: "healthy", instance: { role, workersEnabled } }`) | `503 Service Unavailable` (`degraded` or `shutting_down`) | **External Edge Failover Monitor & Render Health Check** |

- **External Failover Monitor Recommendation:** Poll **`GET /health/ready?format=json`** (every `15–30s`, `5s` timeout, 2–3 consecutive failures to mark down). It verifies both Node.js responsiveness, non-draining state, and live MongoDB Atlas reachability while caching `ping()` for `5s` to prevent Atlas query storms and redacting OS/PID details in production.

---

## 10. Deployment & Rollback Considerations

1. **Synchronized Revisions:** Always deploy the **same Git tag / commit SHA** to both Home Server (`.\deploy\windows\deploy.ps1 -TargetRef <tag>`) and Render (`<RENDER_SERVICE_URL>`).
2. **Schema Compatibility Rule:** Because both instances share database `test` and may briefly run adjacent versions during deployment, all Mongoose schema changes must be **additive and backward-compatible** (never rename or drop active fields in a single step).
3. **Rollback Order:** If a release introduces an API regression:
   - Roll back Home Server immediately via `.\deploy\windows\rollback.ps1` (~5–15 seconds).
   - Trigger Render rollback / redeploy to the matching previous commit SHA in the Render dashboard.

---

## 11. Independent Verification & Failover Test Procedure

### 11.1 Independent Verification Before Enabling Edge Failover
1. **Verify Home Server Primary Locally (PowerShell on Windows):**
   ```powershell
   Invoke-RestMethod "http://127.0.0.1:5001/health/ready?format=json"
   # Expect: status="healthy", environment="production", instance.role="primary", instance.workersEnabled=true
   ```
2. **Verify Render Backup Directly (macOS / Terminal):**
   ```bash
   curl -sS "<RENDER_SERVICE_URL>/health/ready?format=json"
   # Expect: status="healthy", environment="production", instance.role="backup", instance.workersEnabled=false
   ```
3. **Verify Cross-Instance JWT Acceptance:**
   - Obtain an access token via `POST https://api.openidear.xyz/auth/login` (Primary).
   - Call `GET <RENDER_SERVICE_URL>/auth/getProfile` with `Authorization: Bearer <token>` and confirm `200 OK` with matching user profile.

### 11.2 Controlled Failover & Recovery Drill
1. **Baseline:** Confirm `GET https://api.openidear.xyz/health/ready?format=json` returns `instance.role: "primary"`.
2. **Simulate Home Server Outage:** On Windows Home Server, run `Stop-Service openidear-backend`.
3. **Verify Failover to Render:** Once edge failover detects Primary `502`/`503`, confirm `GET https://api.openidear.xyz/health/ready?format=json` returns `200 OK` with `instance.role: "backup"` and `workersEnabled: false`. Confirm read/authenticated endpoints succeed and Render logs show **zero** `[AIWorker]` startup lines.
4. **Restore Home Server:** Run `Start-Service openidear-backend` on Windows.
5. **Verify Recovery:** Confirm local `http://127.0.0.1:5001/health/ready?format=json` returns `200 OK`, edge traffic returns to `instance.role: "primary"`, and queued `media_metadata` AI jobs resume processing on Home Server.

---

## 12. Pre-Launch Checklists

### Render Backup Configuration Checklist
- [ ] Connected to repository `open-idear-be` pinned to the exact approved branch/release commit matching Home Server.
- [ ] Build Command set to `npm ci` and Start Command set to `npm start` (`node index.js`).
- [ ] Health Check Path set to `/health/ready`.
- [ ] `NODE_ENV=production`, `INSTANCE_ROLE=backup`, `ENABLE_BACKGROUND_WORKERS=false`, `HOST=0.0.0.0`.
- [ ] `MONGO_URL` points to the shared MongoDB Atlas `test` database (Render outbound IPs or `0.0.0.0/0` allowed in Atlas Network Access).
- [ ] `SECRET_KEY`, `JWT_EXPIRED`, `JWT_REFRESH_EXPIRED`, `CORS_ALLOW_ORIGINS`, `ROOT_FRONTEND`, `BACKEND_URL` (`https://api.openidear.xyz`), `PAYOS_*`, `CLOUDINARY_*`, `BUNNY_STREAM_*`, `GEMINI_API_KEY`, `ADMIN_EMAIL_ADDRESS`, `PASSWORD`, `SHOP_CRON_SECRET`, and `ANALYTICS_SALT` match Home Server.
- [ ] Verified Render startup logs print: `[Bootstrap] Instance role: backup | Background workers: DISABLED | NODE_ENV: production`.
- [ ] Evaluated Render plan spin-down/cold-start behavior against failover SLA.

### Home Server Primary Configuration Checklist
- [ ] Approved source revision checked out at `C:\HomeServer\applications\openidear\source\open-idear-be` and `npm ci` completed on Windows x64.
- [ ] `WinSW-x64.exe` (`v2.12.0`) installed as `C:\HomeServer\applications\openidear\service\openidear-backend.exe` with `openidear-backend.xml` (`INSTANCE_ROLE=primary`, `ENABLE_BACKGROUND_WORKERS=true`, `HOST=127.0.0.1`, `PORT=5001`).
- [ ] `.env` permissions restricted to `SYSTEM` and `Administrators` (`icacls`).
- [ ] Cloudflare Tunnel service running independently and forwarding to `http://127.0.0.1:5001`.
- [ ] Verified `openidear-backend.out.log` prints: `[Bootstrap] Instance role: primary | Background workers: ENABLED | NODE_ENV: production`.
