const mongoose = require("mongoose");

const providerCooldownStateSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, trim: true },
    model: { type: String, required: true, trim: true },
    quotaCategory: { type: String, default: null },
    cooldownSource: { type: String, default: null },
    cooldownUntil: { type: Date, default: null },
    disabled: { type: Boolean, default: false },
    keyFingerprint: { type: String, default: null },
    lastErrorCategory: { type: String, default: null },
    lastHttpStatus: { type: Number, default: null },
  },
  { timestamps: true, versionKey: false },
);

providerCooldownStateSchema.index({ provider: 1, model: 1 }, { unique: true });

module.exports =
  mongoose.models.ProviderCooldownState ||
  mongoose.model("ProviderCooldownState", providerCooldownStateSchema);
