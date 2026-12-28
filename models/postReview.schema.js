const mongoose = require("mongoose");

/**
 * The approval state of a language version that its author has finished.
 * An article becomes public only when an admin approves it (`postReview.services.js`).
 *
 * One record per language version. `_id` is "<postId>:<locale>", as in `post_drafts`,
 * so records are found without a secondary index (production runs with autoIndex: false).
 */
const postReviewSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    postId: { type: mongoose.Schema.Types.ObjectId, ref: "post", required: true },
    locale: { type: String, enum: ["en", "vi"], required: true },
    status: { type: String, enum: ["pending", "approved", "rejected"], required: true },
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    submittedAt: { type: Date },
    /** What the author has to change. Set when the article is sent back. */
    note: { type: String, default: "" },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    reviewedAt: { type: Date },
  },
  { collection: "post_reviews", timestamps: true }
);

module.exports = mongoose.model("post_review", postReviewSchema);
