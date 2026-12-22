const mongoose = require("mongoose");

const AI_CREDENTIAL_PROVIDERS = [
  "gemini",
  "anthropic",
  "pexels",
  "pixabay",
  "unsplash",
  "brave",
];

const aiCredentialSchema = new mongoose.Schema(
  {
    provider: {
      type: String,
      required: true,
      unique: true,
      enum: AI_CREDENTIAL_PROVIDERS,
      index: true,
    },
    encryptedKey: {
      type: String,
      required: true,
    },
    iv: {
      type: String,
      required: true,
    },
    authTag: {
      type: String,
      required: true,
    },
    maskedKey: {
      type: String,
      required: true,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
    collection: "ai_credentials",
  }
);

const AICredential =
  mongoose.models.AICredential ||
  mongoose.model("AICredential", aiCredentialSchema);

module.exports = {
  AICredential,
  AI_CREDENTIAL_PROVIDERS,
};
