const mongoose = require("mongoose");

const geminiQuotaStateSchema = new mongoose.Schema(
  {
    credentialLabel: { type: String, required: true, trim: true },
    quotaGroup: { type: String, required: true, trim: true },
    model: { type: String, required: true, trim: true },
    quotaCategory: { type: String, default: null },
    cooldownSource: { type: String, default: null },
    cooldownUntil: { type: Date, required: true },
    lastHttpStatus: { type: Number, default: 429 },
  },
  { timestamps: true, versionKey: false },
);

geminiQuotaStateSchema.index(
  { credentialLabel: 1, quotaGroup: 1, model: 1 },
  { unique: true },
);

module.exports = mongoose.models.GeminiQuotaState ||
  mongoose.model("GeminiQuotaState", geminiQuotaStateSchema);
