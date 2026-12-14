const crypto = require("crypto");
const { Service } = require("../core");
const { AIJob, MediaAsset } = require("../models");
const mongoose = require("mongoose");

class AIQueueService extends Service {
  /**
   * Enqueues a new background AI metadata job for a media asset.
   */
  async enqueue(mediaAssetId, userId, options = {}) {
    const fingerprint = `media_metadata_${String(mediaAssetId)}`;
    const job = new AIJob({
      type: "media_metadata",
      capability: "media_metadata",
      user: userId,
      mediaAssetId,
      inputFingerprint: fingerprint,
      status: "queued",
      attempts: 0,
      maxAttempts: options.maxAttempts || 3,
      runAt: new Date(),
      forceOverwrite: !!options.forceOverwrite,
    });
    await job.save();

    await MediaAsset.updateOne(
      { _id: mediaAssetId },
      { $set: { aiStatus: "pending", aiError: null, aiRetryCount: 0 } }
    );

    return job;
  }

  /**
   * Atomically acquires and locks the next eligible media_metadata job with a unique fencing lockToken.
   */
  async acquireNextJob(workerId, lockToken = crypto.randomBytes(8).toString("hex")) {
    const now = new Date();
    return await AIJob.findOneAndUpdate(
      {
        $and: [
          { $or: [{ type: "media_metadata" }, { type: { $exists: false }, mediaAssetId: { $ne: null } }] },
          { status: { $in: ["queued", "pending"] } },
          { runAt: { $lte: now } },
        ],
      },
      {
        $set: {
          status: "processing",
          lockedAt: now,
          lockedBy: workerId,
          lockToken,
          startedAt: now,
        },
      },
      {
        returnDocument: "after",
        sort: { createdAt: 1 }, // FIFO
      }
    );
  }

  _buildOwnershipFilter(jobId, ownership = {}) {
    const filter = {
      _id: jobId,
      status: "processing",
    };
    if (ownership.workerId) {
      filter.lockedBy = ownership.workerId;
    }
    if (ownership.lockToken) {
      filter.lockToken = ownership.lockToken;
    }
    if (ownership.expectedLockedAt) {
      filter.lockedAt = ownership.expectedLockedAt;
    }
    return filter;
  }

  /**
   * Marks a job as completed and updates MediaAsset metadata ONLY if the caller still owns the job lease.
   * Prevents a stale/paused worker from committing results after losing lease ownership.
   */
  async completeJob(jobId, mediaAssetId, aiResult, forceOverwrite = false, ownership = {}) {
    const ownershipFilter = this._buildOwnershipFilter(jobId, ownership);
    const session = await mongoose.startSession();
    let committed = false;

    try {
      await session.withTransaction(async () => {
        const generatedAt = new Date();

        // 1. Atomically verify lease ownership & transition job to completed FIRST
        const claimedJob = await AIJob.findOneAndUpdate(
          ownershipFilter,
          {
            $set: {
              status: "completed",
              error: null,
              completedAt: generatedAt,
              lockedAt: null,
              lockedBy: null,
              lockToken: null,
            },
          },
          { session, returnDocument: "after" }
        );

        if (!claimedJob) {
          committed = false;
          return;
        }

        // 2. Fetch current media asset to inspect existing user-written metadata
        const asset = await MediaAsset.findOne({ _id: mediaAssetId }).session(session);
        if (asset) {
          const updates = {
            aiStatus: "completed",
            aiError: null,
            aiMetadata: {
              altText: aiResult.altText,
              description: aiResult.description,
              tags: aiResult.tags,
              confidence: aiResult.confidence,
              model: aiResult.model || "gemini-2.0-flash",
              generatedAt,
            },
          };

          if (forceOverwrite) {
            updates.altText = aiResult.altText;
            updates.description = aiResult.description;
            updates.tags = aiResult.tags;
            updates.userEditedFields = [];
          } else {
            const editedFields = asset.userEditedFields || [];
            if (!editedFields.includes("altText")) {
              updates.altText = aiResult.altText;
            }
            if (!editedFields.includes("description")) {
              updates.description = aiResult.description;
            }
            if (!editedFields.includes("tags")) {
              updates.tags = aiResult.tags;
            }
          }

          await MediaAsset.updateOne({ _id: mediaAssetId }, { $set: updates }).session(session);
        }

        committed = true;
      });
    } finally {
      await session.endSession();
    }

    if (!committed) {
      console.warn(
        `[AIQueueService] Rejected stale completeJob commit for job ${jobId} (worker ownership lost).`
      );
      return { committed: false, reason: "stale_worker_ownership_lost" };
    }

    return { committed: true };
  }

  /**
   * Registers a job failure with atomic ownership fencing.
   * Increments attempts and sets exponential backoff, or marks terminal failed if retries are exhausted.
   */
  async failJob(jobId, mediaAssetId, errorMsg, ownership = {}) {
    const job = await AIJob.findOne(this._buildOwnershipFilter(jobId, ownership));
    if (!job) {
      return { updated: false, reason: "stale_worker_ownership_lost" };
    }

    const currentAttempts =
      typeof job.attempts === "number"
        ? job.attempts
        : typeof job.retryCount === "number"
          ? job.retryCount
          : 0;
    const maxAttempts =
      typeof job.maxAttempts === "number"
        ? job.maxAttempts
        : typeof job.maxRetries === "number"
          ? job.maxRetries
          : 3;

    const newAttempts = currentAttempts + 1;
    const isExhausted = newAttempts >= maxAttempts;
    const ownershipFilter = this._buildOwnershipFilter(jobId, {
      workerId: ownership.workerId ?? job.lockedBy,
      lockToken: ownership.lockToken ?? job.lockToken,
      expectedLockedAt: ownership.expectedLockedAt ?? job.lockedAt,
    });

    let updated = false;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        if (isExhausted) {
          const claimed = await AIJob.findOneAndUpdate(
            ownershipFilter,
            {
              $set: {
                status: "failed",
                error: errorMsg,
                attempts: newAttempts,
                completedAt: new Date(),
                lockedAt: null,
                lockedBy: null,
                lockToken: null,
              },
            },
            { session, returnDocument: "after" }
          );
          if (!claimed) return;

          await MediaAsset.updateOne(
            { _id: mediaAssetId },
            { $set: { aiStatus: "failed", aiError: errorMsg, aiRetryCount: newAttempts } }
          ).session(session);
          updated = true;
        } else {
          const delaySec = 30 * Math.pow(2, newAttempts - 1);
          const nextRun = new Date(Date.now() + delaySec * 1000);

          const claimed = await AIJob.findOneAndUpdate(
            ownershipFilter,
            {
              $set: {
                status: "queued",
                runAt: nextRun,
                error: errorMsg,
                attempts: newAttempts,
                lockedAt: null,
                lockedBy: null,
                lockToken: null,
              },
            },
            { session, returnDocument: "after" }
          );
          if (!claimed) return;

          await MediaAsset.updateOne(
            { _id: mediaAssetId },
            {
              $set: {
                aiStatus: "pending",
                aiError: `Attempt ${newAttempts} failed: ${errorMsg}`,
                aiRetryCount: newAttempts,
              },
            }
          ).session(session);
          updated = true;
        }
      });
    } finally {
      await session.endSession();
    }

    return { updated, isExhausted };
  }

  /**
   * Safely releases an active job lease on graceful worker shutdown without incrementing attempts.
   */
  async releaseJobLease(jobId, workerId, lockToken = null) {
    if (!jobId || !workerId || mongoose.connection.readyState !== 1) {
      return false;
    }

    const filter = this._buildOwnershipFilter(jobId, { workerId, lockToken });
    const released = await AIJob.findOneAndUpdate(
      filter,
      {
        $set: {
          status: "queued",
          runAt: new Date(),
          lockedAt: null,
          lockedBy: null,
          lockToken: null,
        },
      },
      { returnDocument: "after" }
    );

    return Boolean(released);
  }

  /**
   * Atomically recovers crashed/abandoned media_metadata processing jobs past leaseDurationMs.
   */
  async recoverStuckJobs(leaseDurationMs = 5 * 60 * 1000) {
    const cutoff = new Date(Date.now() - leaseDurationMs);

    const stuckJobs = await AIJob.find({
      $and: [
        { $or: [{ type: "media_metadata" }, { type: { $exists: false }, mediaAssetId: { $ne: null } }] },
        { status: "processing" },
        { lockedAt: { $lt: cutoff } },
      ],
    }).limit(50);

    let recovered = 0;
    for (const job of stuckJobs) {
      const res = await this.failJob(
        job._id,
        job.mediaAssetId,
        `Job lease timeout: worker did not complete the job within ${leaseDurationMs / 1000}s.`,
        {
          workerId: job.lockedBy,
          lockToken: job.lockToken,
          expectedLockedAt: job.lockedAt,
        }
      );
      if (res && res.updated) {
        recovered++;
      }
    }

    return recovered;
  }
}

module.exports = new AIQueueService();
