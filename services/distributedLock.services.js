const os = require("os");
const crypto = require("crypto");
const mongoose = require("mongoose");
const DistributedLock = require("../models/distributedLock.schema");

class DistributedLockService {
  constructor() {
    this.defaultOwnerId = `${os.hostname()}_pid${process.pid}_${crypto.randomBytes(4).toString("hex")}`;
  }

  /**
   * Atomically acquires or renews a database-backed lease lock.
   * Succeeds ONLY if the lock does not exist, has expired (expiresAt <= now),
   * or is already held by the same ownerId.
   *
   * Returns { acquired: boolean, fencingToken: number|null, lock: Object|null }
   */
  async acquireOrRenew(lockKey, ownerId = this.defaultOwnerId, leaseDurationMs = 60000, meta = {}) {
    if (!lockKey) throw new Error("lockKey is required");
    if (mongoose.connection.readyState !== 1) {
      return { acquired: false, fencingToken: null, lock: null };
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseDurationMs);
    const instanceRole = meta.instanceRole || process.env.INSTANCE_ROLE || "unknown";

    try {
      const updated = await DistributedLock.findOneAndUpdate(
        {
          _id: lockKey,
          $or: [{ expiresAt: { $lte: now } }, { ownerId }],
        },
        {
          $set: {
            ownerId,
            instanceRole,
            renewedAt: now,
            expiresAt,
          },
          $setOnInsert: {
            acquiredAt: now,
          },
          $inc: {
            fencingToken: 1,
          },
        },
        {
          upsert: true,
          returnDocument: "after",
        }
      );

      if (updated && updated.ownerId === ownerId) {
        return {
          acquired: true,
          fencingToken: updated.fencingToken,
          lock: updated,
        };
      }

      return { acquired: false, fencingToken: null, lock: null };
    } catch (err) {
      // E11000 duplicate key happens cleanly when another instance won the race on upsert
      // or holds an unexpired lock with a different ownerId
      if (err && (err.code === 11000 || String(err.message || "").includes("E11000"))) {
        return { acquired: false, fencingToken: null, lock: null };
      }
      throw err;
    }
  }

  /**
   * Releases a held lease ONLY if still owned by ownerId (and optional fencingToken).
   */
  async release(lockKey, ownerId = this.defaultOwnerId, fencingToken = null) {
    if (!lockKey || mongoose.connection.readyState !== 1) {
      return false;
    }

    const filter = {
      _id: lockKey,
      ownerId,
      ...(typeof fencingToken === "number" ? { fencingToken } : {}),
    };

    const res = await DistributedLock.deleteOne(filter);
    return Boolean(res && res.deletedCount > 0);
  }

  /**
   * Executes an exclusive async task only if the distributed lock is acquired,
   * releasing the lock in `finally`.
   */
  async withExclusiveLock(lockKey, leaseDurationMs, fn, ownerId = this.defaultOwnerId) {
    const lease = await this.acquireOrRenew(lockKey, ownerId, leaseDurationMs);
    if (!lease.acquired) {
      return { executed: false, reason: "lock_held_by_another_instance", result: null };
    }

    try {
      const result = await fn({ ownerId, fencingToken: lease.fencingToken });
      return { executed: true, fencingToken: lease.fencingToken, result };
    } finally {
      try {
        await this.release(lockKey, ownerId, lease.fencingToken);
      } catch (releaseErr) {
        console.warn(`[DistributedLock] Non-fatal error releasing lock '${lockKey}': ${releaseErr.message}`);
      }
    }
  }
}

module.exports = new DistributedLockService();
module.exports.DistributedLockService = DistributedLockService;
