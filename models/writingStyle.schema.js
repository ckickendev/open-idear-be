const mongoose = require("mongoose");

/**
 * Articles an author likes, kept as examples of how they write.
 *
 * `_id` is the owner's user id: one record per user, found without a secondary
 * index (production runs with autoIndex: false). Only excerpts are stored, copied
 * when the example is added, so later edits to the article do not change them.
 */
const writingStyleSchema = new mongoose.Schema(
  {
    _id: { type: mongoose.Schema.Types.ObjectId, ref: "user", required: true },
    enabled: { type: Boolean, default: true },
    examples: [
      {
        title: { type: String, required: true },
        locale: { type: String, enum: ["en", "vi"], required: true },
        excerpt: { type: String, required: true },
        postId: { type: mongoose.Schema.Types.ObjectId, ref: "post" },
      },
    ],
  },
  { collection: "writing_styles" }
);

module.exports = mongoose.model("writing_style", writingStyleSchema);
