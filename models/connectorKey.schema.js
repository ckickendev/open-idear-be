const mongoose = require("mongoose");

/**
 * Personal key that lets an author's Claude account reach the /mcp endpoint.
 *
 * `_id` is the owner's user id: this gives one key per user and fast lookup
 * without a secondary index (production runs with autoIndex: false).
 * Only a SHA-256 hash is stored. The key itself is shown once, on creation.
 */
const connectorKeySchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId, ref: "user", required: true },
    keyHash: { type: String, required: true },
    keyHint: { type: String, required: true },
    createdAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: null },
  },
  { collection: "connector_keys" }
);

module.exports = mongoose.model("connector_key", connectorKeySchema);
