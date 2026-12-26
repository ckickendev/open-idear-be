const mongoose = require("mongoose");

/**
 * Unpublished edits to a published article, one record per language version.
 *
 * Kept apart from `post_translation` because public queries return that document as
 * a whole: an edit stored there could reach readers.
 * `_id` is "<postId>:<locale>", so records are found without a secondary index
 * (production runs with autoIndex: false).
 */
const postDraftSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    postId: { type: mongoose.Schema.Types.ObjectId, ref: "post", required: true },
    locale: { type: String, enum: ["en", "vi"], required: true },
    /** Only the fields that differ from the published article. */
    changes: { type: mongoose.Schema.Types.Mixed, required: true },
    /** The old version this draft was restored from. Publishing records it in the version history. */
    restoredFrom: { type: String },
  },
  { collection: "post_drafts", timestamps: true, minimize: false }
);

module.exports = mongoose.model("post_draft", postDraftSchema);
