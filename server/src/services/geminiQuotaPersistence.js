const GeminiQuotaState = require("../models/GeminiQuotaState");
const { sharedGeminiQuotaCoordinator } = require("./geminiQuotaCoordinator");

async function persistCredentialCooldown(entry) {
  await GeminiQuotaState.findOneAndUpdate(
    {
      credentialLabel: entry.credentialLabel,
      quotaGroup: entry.quotaGroup,
      model: entry.model,
    },
    {
      $set: {
        quotaCategory: entry.quotaCategory || null,
        cooldownSource: entry.cooldownSource || null,
        cooldownUntil: new Date(entry.cooldownUntil),
        lastHttpStatus: 429,
      },
    },
    { upsert: true, runValidators: true },
  );
}

async function restorePersistedQuotaCooldowns({ now = Date.now(), coordinator = sharedGeminiQuotaCoordinator, quotaGroups = null } = {}) {
  const query = { cooldownUntil: { $gt: new Date(now) } };
  if (Array.isArray(quotaGroups) && quotaGroups.length) query.quotaGroup = { $in: quotaGroups };
  const entries = await GeminiQuotaState.find(query)
    .select("credentialLabel quotaGroup model quotaCategory cooldownSource cooldownUntil")
    .lean();
  for (const entry of entries) {
    coordinator.restoreCredentialCooldown({
      credentialLabel: entry.credentialLabel,
      quotaGroup: entry.quotaGroup,
      model: entry.model,
      quotaCategory: entry.quotaCategory,
      cooldownSource: entry.cooldownSource,
      cooldownUntil: entry.cooldownUntil.getTime(),
    });
  }
  return entries.length;
}

module.exports = { persistCredentialCooldown, restorePersistedQuotaCooldowns };
