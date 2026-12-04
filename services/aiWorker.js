const crypto = require("crypto");
const mongoose = require("mongoose");
const { MediaAsset } = require("../models");
const aiQueueService = require("./aiQueue.services");
const aiAnalysisService = require("./aiAnalysis.services");
const distributedLockService = require("./distributedLock.services");

const WORKER_LOCK_KEY = "worker:ai_media_metadata";

class AIWorker {
  constructor() {
    this.workerId = `worker_${crypto.randomBytes(4).toString("hex")}`;
    this.running = false;
    this.timer = null;
    this.pollIntervalMs = 5000; // 5 seconds
    this.standbyPollIntervalMs = 15000; // 15 seconds when another instance holds worker lease
    this.workerLeaseDurationMs = 60 * 1000; // 60s distributed worker coordinator lease
    this.leaseDurationMs = 5 * 60 * 1000; // 5 minutes per-job lease timeout
    this.lastStuckRecovery = 0;
    this.consecutiveFailures = 0;
    this.activeJobPromise = null;
    this.activeAbortController = null;
    this.activeJobLease = null; // { jobId, lockToken }
    this.holdsDistributedLock = false;
    this.fencingToken = null;
  }

  /**
   * Starts the polling worker loop.
   */
  start() {
    if (this.running) return;
    this.running = true;
    console.log(`[AIWorker] Started background daemon (Worker ID: ${this.workerId})`);
    this._runLoop();
  }

  /**
   * Stops the polling worker loop, aborts any in-flight external AI/HTTP requests,
   * waits (up to timeoutMs) for active operations to settle, and releases held leases cleanly.
   */
  async stop(timeoutMs = 12000) {
    const wasRunning = this.running;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error("AIWorker shutting down"));
      } catch {}
    }

    if (this.activeJobPromise) {
      console.log(`[AIWorker] Waiting up to ${timeoutMs}ms for in-flight job to settle...`);
      let timeoutHandle;
      const timeoutPromise = new Promise((resolve) => {
        timeoutHandle = setTimeout(resolve, timeoutMs);
        if (timeoutHandle.unref) timeoutHandle.unref();
      });
      try {
        await Promise.race([this.activeJobPromise, timeoutPromise]);
      } finally {
        clearTimeout(timeoutHandle);
      }
    }

    // Release interrupted job lease so another instance or next startup processes it immediately
    if (this.activeJobLease && mongoose.connection.readyState === 1) {
      const { jobId, lockToken } = this.activeJobLease;
      try {
        const released = await aiQueueService.releaseJobLease(jobId, this.workerId, lockToken);
        if (released) {
          console.log(`[AIWorker] Released interrupted job lease ${jobId} back to queue.`);
        }
      } catch (releaseErr) {
        console.warn(`[AIWorker] Non-fatal error releasing job lease ${jobId}: ${releaseErr.message}`);
      } finally {
        this.activeJobLease = null;
      }
    }

    // Release exclusive distributed worker lock
    if (this.holdsDistributedLock && mongoose.connection.readyState === 1) {
      try {
        await distributedLockService.release(WORKER_LOCK_KEY, this.workerId, this.fencingToken);
      } catch (lockErr) {
        console.warn(`[AIWorker] Non-fatal error releasing distributed worker lock: ${lockErr.message}`);
      } finally {
        this.holdsDistributedLock = false;
        this.fencingToken = null;
      }
    }

    if (wasRunning) {
      console.log(`[AIWorker] Stopped background daemon`);
    }
  }

  /**
   * Main loop execution sequence with database-backed exclusive worker coordination.
   */
  async _runLoop() {
    if (!this.running) return;

    // 0. Ensure database connection is ready before querying
    if (mongoose.connection.readyState !== 1) {
      this.timer = setTimeout(() => this._runLoop(), 3000);
      if (this.timer.unref) this.timer.unref();
      return;
    }

    try {
      // 1. Acquire or renew exclusive distributed worker lease in MongoDB
      const lease = await distributedLockService.acquireOrRenew(
        WORKER_LOCK_KEY,
        this.workerId,
        this.workerLeaseDurationMs
      );
      if (!lease.acquired) {
        if (this.holdsDistributedLock) {
          console.warn(
            `[AIWorker] Lost distributed worker lease (${WORKER_LOCK_KEY}) to another active instance; entering standby.`
          );
        }
        this.holdsDistributedLock = false;
        this.fencingToken = null;
        if (!this.running) return;
        this.timer = setTimeout(() => this._runLoop(), this.standbyPollIntervalMs);
        if (this.timer.unref) this.timer.unref();
        return;
      }

      this.holdsDistributedLock = true;
      this.fencingToken = lease.fencingToken;

      // 2. Recover any stuck jobs from crashed worker instances (throttled to once every 60s)
      const now = Date.now();
      if (now - this.lastStuckRecovery > 60000) {
        await aiQueueService.recoverStuckJobs(this.leaseDurationMs);
        this.lastStuckRecovery = now;
      }

      // 3. Poll and lock the next eligible job with a per-execution fencing token
      const lockToken = crypto.randomBytes(8).toString("hex");
      const job = await aiQueueService.acquireNextJob(this.workerId, lockToken);

      this.consecutiveFailures = 0;

      if (job) {
        const effectiveToken = job.lockToken || lockToken;
        this.activeJobLease = { jobId: job._id, lockToken: effectiveToken };

        if (!this.running) {
          await aiQueueService.releaseJobLease(job._id, this.workerId, effectiveToken);
          this.activeJobLease = null;
          return;
        }

        console.log(`[AIWorker] Locked job ${job._id} for media asset ${job.mediaAssetId}`);
        this.activeAbortController = new AbortController();
        this.activeJobPromise = this._processJob(
          job,
          this.activeAbortController.signal,
          effectiveToken
        );
        try {
          await this.activeJobPromise;
        } finally {
          this.activeJobPromise = null;
          this.activeAbortController = null;
        }

        if (!this.running) return;
        this.timer = setTimeout(() => this._runLoop(), 0);
        if (this.timer.unref) this.timer.unref();
        return;
      }
    } catch (err) {
      this.consecutiveFailures = (this.consecutiveFailures || 0) + 1;
      const isNetworkIssue =
        err.name === "MongoNetworkTimeoutError" ||
        err.name === "MongoServerSelectionError" ||
        err.code === "ENOTFOUND" ||
        err.code === "ETIMEDOUT" ||
        err.code === "ECONNREFUSED" ||
        (err.message && (err.message.includes("ENOTFOUND") || err.message.includes("timed out")));

      const backoffMs = isNetworkIssue
        ? Math.min(30000, 5000 * Math.pow(1.5, Math.min(this.consecutiveFailures, 4)))
        : this.pollIntervalMs;

      if (this.consecutiveFailures <= 3 || this.consecutiveFailures % 5 === 0) {
        console.warn(
          `[AIWorker] Polling paused due to DB/network connectivity (${err.message}). Retrying in ${(backoffMs / 1000).toFixed(0)}s...`
        );
      }

      if (!this.running) return;
      this.timer = setTimeout(() => this._runLoop(), backoffMs);
      if (this.timer.unref) this.timer.unref();
      return;
    }

    if (!this.running) return;
    this.timer = setTimeout(() => this._runLoop(), this.pollIntervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  /**
   * Processes a single enqueued job with cooperative shutdown abort & fenced DB ownership checks.
   */
  async _processJob(job, signal, lockToken = null) {
    const { _id: jobId, mediaAssetId } = job;
    const ownership = { workerId: this.workerId, lockToken };
    const isShuttingDown = () =>
      !this.running || Boolean(signal?.aborted) || mongoose.connection.readyState !== 1;

    try {
      if (isShuttingDown()) {
        console.log(`[AIWorker] Shutdown in progress — deferring job ${jobId} for lease release.`);
        return;
      }

      // 1. Update MediaAsset status to processing
      await MediaAsset.updateOne(
        { _id: mediaAssetId },
        { $set: { aiStatus: "processing", aiError: null } }
      );

      if (isShuttingDown()) return;

      // 2. Fetch target MediaAsset details
      const asset = await MediaAsset.findOne({ _id: mediaAssetId, del_flag: 0 });
      if (!asset) {
        throw new Error(`Media asset ${mediaAssetId} not found or has been soft-deleted.`);
      }

      // 3. Determine best image URL to analyze
      const imageUrl = asset.urls.thumbnail_md || asset.urls.webp || asset.urls.original;
      if (!imageUrl) {
        throw new Error("No valid storage URLs found on media asset.");
      }

      console.log(`[AIWorker] Fetching and analyzing image: ${imageUrl} (${asset.mimeType})`);

      // 4. Download buffer and execute multimodal Gemini analysis
      const analysisResult = await aiAnalysisService.analyzeImage(imageUrl, asset.mimeType, {
        ...(signal ? { signal } : {}),
      });

      if (isShuttingDown()) {
        console.log(`[AIWorker] Shutdown detected after analysis for job ${jobId}; skipping DB writes.`);
        return;
      }

      console.log(
        `[AIWorker] Analysis succeeded for job ${jobId}. AltText length: ${analysisResult.altText.length}, Tags count: ${analysisResult.tags.length}`
      );

      // 5. Run OCR analysis in sequence
      try {
        console.log(`[AIWorker] Running OCR analysis for media asset ${mediaAssetId}...`);
        const { ocrService } = require("./ocr.services");
        await ocrService.processAssetOCR(mediaAssetId, signal ? { signal } : undefined);
      } catch (ocrErr) {
        if (!isShuttingDown()) {
          console.error(`[AIWorker] OCR processing failed for asset ${mediaAssetId}:`, ocrErr.message);
        }
      }

      if (isShuttingDown()) {
        console.log(`[AIWorker] Shutdown detected before completing job ${jobId}; deferring for lease release.`);
        return;
      }

      // 6. Complete job with fenced ownership check
      await aiQueueService.completeJob(
        jobId,
        mediaAssetId,
        analysisResult,
        job.forceOverwrite,
        ownership
      );
      this.activeJobLease = null;
    } catch (err) {
      if (isShuttingDown()) {
        console.log(`[AIWorker] Job ${jobId} aborted cleanly for shutdown; pending lease release.`);
        return;
      }

      console.error(`[AIWorker] Failed to process job ${jobId}:`, err.message);

      try {
        await aiQueueService.failJob(jobId, mediaAssetId, err.message, ownership);
      } catch (failErr) {
        console.error(`[AIWorker] Critical failure trying to register job error state:`, failErr.message);
      } finally {
        this.activeJobLease = null;
      }
    }
  }
}

module.exports = new AIWorker();
module.exports.AIWorker = AIWorker;
module.exports.WORKER_LOCK_KEY = WORKER_LOCK_KEY;
