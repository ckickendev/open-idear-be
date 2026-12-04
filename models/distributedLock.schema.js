const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * MongoDB-backed distributed lease & monotonic fencing token document.
 * Coordinates exclusive background workers and scheduled tasks across
 * Home Server (primary) and Render (backup) instances sharing database `test`.
 */
const distributedLockSchema = new Schema(
  {
    _id: {
      type: String,
      required: true, // Logical lock key, e.g. "worker:ai_media_metadata"
    },
    ownerId: {
      type: String,
      required: true,
    },
    instanceRole: {
      type: String,
      default: "unknown",
    },
    fencingToken: {
      type: Number,
      default: 1,
    },
    acquiredAt: {
      type: Date,
      required: true,
    },
    renewedAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
  },
  {
    timestamps: true,
    collection: "distributed_locks",
    versionKey: false,
  }
);

module.exports = mongoose.model("distributed_lock", distributedLockSchema);
