export const APPROVAL_INTENTS = Object.freeze(["yes", "no", "unclear"]);

const YES_PATTERNS = [
  /^(?:yes|y)\b/,
  /\bdo it\b/,
  /\bgo ahead\b/,
  /\bapprove(?:d)?\b/,
  /\brun it\b/,
  /\bplease do\b/,
  /\bok(?:ay)?(?:\s+do it)?\b/,
  /\bsounds good\b/,
  /\blooks good\b/,
];

const NO_PATTERNS = [
  /^(?:no|n|nope)\b/,
  /\bdo not\b/,
  /\bdon't\b/,
  /\bdeny\b/,
  /\breject\b/,
  /\bcancel\b/,
  /\bnot now\b/,
  /\bnever mind\b/,
  /\bstop\b/,
];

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
  if (APPROVAL_INTENTS.includes(normalized)) {
    return normalized;
  }
  if (YES_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "yes";
  }
  if (NO_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return "no";
  }
  return "unclear";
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
