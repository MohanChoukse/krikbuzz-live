function numericTokens(value) {
  return String(value ?? "").match(/\b\d[\d,]*(?:\.\d+)?\b/g) || [];
}

function normalizedNumber(value) {
  const parsed = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(parsed) ? String(parsed) : null;
}

/** Reject generated numeric claims absent from the verified JSON facts. */
function hasUnsupportedNumericClaims(output, verifiedFacts) {
  const allowed = new Set(
    numericTokens(JSON.stringify(verifiedFacts)).map(normalizedNumber).filter(Boolean),
  );
  return numericTokens(output).some((token) => !allowed.has(normalizedNumber(token)));
}

module.exports = { hasUnsupportedNumericClaims };
