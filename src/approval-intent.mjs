export const APPROVAL_INTENTS = Object.freeze(["yes", "no", "unclear"]);

function extractExplicitIntentToken(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) {
    return "";
  }

  const lines = normalized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
      .replace(/^\[[^\]]+\]\s*/, "")
      .replace(/[.!?,;:)\]]+$/g, "")
      .trim();
    if (APPROVAL_INTENTS.includes(line)) {
      return line;
    }
  }

  return normalized;
}

export function normalizeApprovalIntent(value) {
  const normalized = extractExplicitIntentToken(value);
  return APPROVAL_INTENTS.includes(normalized) ? normalized : "unclear";
}

export async function classifyApprovalIntent({ replyText, classifier } = {}) {
  if (typeof classifier === "function") {
    const result = await classifier({
      replyText: String(replyText || ""),
      intents: APPROVAL_INTENTS,
    });
    return normalizeApprovalIntent(result);
  }

  // Conservative fallback. Richer scanner-style review should be injected.
  return normalizeApprovalIntent(replyText);
}
