const crypto = require("crypto");
const mongoose = require("mongoose");
const { AIJob, MediaAsset } = require("../models");
const aiQueueService = require("./aiQueue.services");
const aiAnalysisService = require("./aiAnalysis.services");

class AIWorker {
  constructor() {
    this.workerId = `worker_${crypto.randomBytes(4).toString("hex")}`;
    this.running = false;
    this.timer = null;
    this.pollIntervalMs = 5000; // 5 seconds
    this.leaseDurationMs = 5 * 60 * 1000; // 5 minutes lease timeout
    this.lastStuckRecovery = 0;
    this.consecutiveFailures = 0;
    this.activeJobPromise = null;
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
   * Stops the polling worker loop and waits (up to timeoutMs) for any active job to settle.
   */
  async stop(timeoutMs = 10000) {
    const wasRunning = this.running;
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    if (this.activeJobPromise) {
      console.log(`[AIWorker] Waiting up to ${timeoutMs}ms for in-flight job to complete...`);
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

    if (wasRunning) {
      console.log(`[AIWorker] Stopped background daemon`);
    }
  }

  /**
   * Main loops execution sequence.
   */
  async _runLoop() {
    if (!this.running) return;

    // 0. Ensure database connection is ready before querying
    if (mongoose.connection.readyState !== 1) {
      // Defer polling until database is connected (0: disconnected, 2: connecting, 3: disconnecting)
      this.timer = setTimeout(() => this._runLoop(), 3000);
      return;
    }

    try {
      // 1. Recover any stuck jobs from crashed worker instances (throttled to once every 60s)
      const now = Date.now();
      if (now - this.lastStuckRecovery > 60000) {
        await aiQueueService.recoverStuckJobs(this.leaseDurationMs);
        this.lastStuckRecovery = now;
      }

      // 2. Poll and lock the next eligible job
      const job = await aiQueueService.acquireNextJob(this.workerId);
      
      // Successfully polled MongoDB - reset failure counter
      this.consecutiveFailures = 0;

      if (job) {
        console.log(`[AIWorker] Locked job ${job._id} for media asset ${job.mediaAssetId}`);
        this.activeJobPromise = this._processJob(job);
        try {
          await this.activeJobPromise;
        } finally {
          this.activeJobPromise = null;
        }

        if (!this.running) return;
        // Immediately try to process next job without delay
        this.timer = setTimeout(() => this._runLoop(), 0);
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
        console.warn(`[AIWorker] Polling paused due to DB/network connectivity (${err.message}). Retrying in ${(backoffMs / 1000).toFixed(0)}s...`);
      }

      this.timer = setTimeout(() => this._runLoop(), backoffMs);
      return;
    }

    // Schedule next regular poll
    this.timer = setTimeout(() => this._runLoop(), this.pollIntervalMs);
  }

  /**
   * Processes a single enqueued job.
   */
  async _processJob(job) {
    const { _id: jobId, mediaAssetId } = job;

    try {
      // 1. Update MediaAsset status to processing
      await MediaAsset.updateOne(
        { _id: mediaAssetId },
        { $set: { aiStatus: "processing", aiError: null } }
      );

      // 2. Fetch target MediaAsset details
      const asset = await MediaAsset.findOne({ _id: mediaAssetId, del_flag: 0 });
      if (!asset) {
        throw new Error(`Media asset ${mediaAssetId} not found or has been soft-deleted.`);
      }

      // 3. Determine best image URL to analyze (prefer medium thumbnail to save bandwidth)
      const imageUrl = asset.urls.thumbnail_md || asset.urls.webp || asset.urls.original;
      if (!imageUrl) {
        throw new Error("No valid storage URLs found on media asset.");
      }

      console.log(`[AIWorker] Fetching and analyzing image: ${imageUrl} (${asset.mimeType})`);

      // 4. Download buffer and execute multimodal Gemini analysis
      const analysisResult = await aiAnalysisService.analyzeImage(imageUrl, asset.mimeType);

      console.log(`[AIWorker] Analysis succeeded for job ${jobId}. AltText length: ${analysisResult.altText.length}, Tags count: ${analysisResult.tags.length}`);

      // 5. Run OCR analysis in parallel/sequence
      try {
        console.log(`[AIWorker] Running OCR analysis for media asset ${mediaAssetId}...`);
        const { ocrService } = require("./ocr.services");
        await ocrService.processAssetOCR(mediaAssetId);
      } catch (ocrErr) {
        console.error(`[AIWorker] OCR processing failed for asset ${mediaAssetId}:`, ocrErr.message);
        // Graceful fallback: do not block visual completion updates if OCR fails
      }

      // 6. Complete job and update asset values in database
      await aiQueueService.completeJob(jobId, mediaAssetId, analysisResult, job.forceOverwrite);

    } catch (err) {
      console.error(`[AIWorker] Failed to process job ${jobId}:`, err.message);
      
      // Attempt to gracefully fail/retry the job
      try {
        await aiQueueService.failJob(jobId, mediaAssetId, err.message);
      } catch (failErr) {
        console.error(`[AIWorker] Critical failure trying to register job error state:`, failErr.message);
      }
    }
  }
}

module.exports = new AIWorker();
