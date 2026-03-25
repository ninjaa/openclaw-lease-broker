import fs from "node:fs/promises";
import path from "node:path";

function truncate(text, maxChars) {
  return String(text || "").slice(0, maxChars).trim();
}

function extractPersistedMessagePayload(entry) {
  if (!entry || entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
    return undefined;
  }
  return entry.message;
}

export function extractMessageText(message, maxChars = 2000) {
  if (!message || typeof message !== "object") {
    return "";
  }
  if (typeof message.content === "string") {
    return truncate(message.content, maxChars);
  }
  if (typeof message.text === "string") {
    return truncate(message.text, maxChars);
  }
  if (Array.isArray(message.content)) {
    const text = message.content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (!part || typeof part !== "object") {
          return "";
        }
        if (typeof part.text === "string") {
          return part.text;
        }
        if (typeof part.input_text === "string") {
          return part.input_text;
        }
        if (typeof part.content === "string") {
          return part.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return truncate(text, maxChars);
  }
  if (message.content && typeof message.content === "object") {
    if (typeof message.content.text === "string") {
      return truncate(message.content.text, maxChars);
    }
    if (typeof message.content.content === "string") {
      return truncate(message.content.content, maxChars);
    }
  }
  return "";
}

export function extractLatestMessageText(messages, role, maxChars = 2000) {
  for (let index = (messages?.length || 0) - 1; index >= 0; index -= 1) {
    const message = extractPersistedMessagePayload(messages[index]) || messages[index];
    if (!message || message.role !== role) {
      continue;
    }
    const text = extractMessageText(message, maxChars);
    if (text) {
      return { message, text, index };
    }
  }
  return undefined;
}

export function extractPreviousAssistantText(messages, beforeIndex, maxChars = 2000) {
  const upperBound =
    typeof beforeIndex === "number" && beforeIndex >= 0
      ? Math.min(beforeIndex - 1, messages.length - 1)
      : messages.length - 1;
  for (let index = upperBound; index >= 0; index -= 1) {
    const message = extractPersistedMessagePayload(messages[index]) || messages[index];
    if (!message || message.role !== "assistant") {
      continue;
    }
    const text = extractMessageText(message, maxChars);
    if (text) {
      return text;
    }
  }
  return "";
}

function findPersistedSessionId(indexPayload, sessionKey) {
  if (!sessionKey || !indexPayload) {
    return "";
  }
  if (typeof indexPayload === "object" && !Array.isArray(indexPayload)) {
    const direct = indexPayload[sessionKey];
    if (direct && typeof direct === "object") {
      return String(direct.sessionId || direct.id || "").trim();
    }
    const recent = Array.isArray(indexPayload.recent) ? indexPayload.recent : [];
    for (const item of recent) {
      if (item?.key === sessionKey) {
        return String(item.sessionId || item.id || "").trim();
      }
    }
    const legacy = Array.isArray(indexPayload.sessions) ? indexPayload.sessions : [];
    for (const item of legacy) {
      if (item?.key === sessionKey) {
        return String(item.sessionId || item.id || "").trim();
      }
    }
    return "";
  }
  if (Array.isArray(indexPayload)) {
    for (const item of indexPayload) {
      if (item?.key === sessionKey) {
        return String(item.sessionId || item.id || "").trim();
      }
    }
  }
  return "";
}

export async function loadLatestSessionApprovalMessages(baseStateDir, agentId, sessionKey) {
  if (!baseStateDir || !sessionKey) {
    return undefined;
  }
  const safeAgentId = String(agentId || "main").trim() || "main";
  const sessionsDir = path.join(baseStateDir, "agents", safeAgentId, "sessions");
  const indexPath = path.join(sessionsDir, "sessions.json");
  try {
    const rawIndex = await fs.readFile(indexPath, "utf8");
    const sessionId = findPersistedSessionId(JSON.parse(rawIndex), sessionKey);
    if (!sessionId) {
      return undefined;
    }
    const transcriptPath = path.join(sessionsDir, `${sessionId}.jsonl`);
    const lines = (await fs.readFile(transcriptPath, "utf8"))
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    let latestUserText = "";
    let previousAssistantText = "";
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      let parsed;
      try {
        parsed = JSON.parse(lines[index]);
      } catch {
        continue;
      }
      const message = extractPersistedMessagePayload(parsed);
      if (!message) {
        continue;
      }
      if (!latestUserText && message.role === "user") {
        latestUserText = extractMessageText(message, 2000);
        continue;
      }
      if (latestUserText && message.role === "assistant") {
        previousAssistantText = extractMessageText(message, 2000);
        break;
      }
    }
    if (!latestUserText) {
      return undefined;
    }
    return { latestUserText, previousAssistantText };
  } catch {
    return undefined;
  }
}

export function normalizeApprovalIntentText(text) {
  const raw = String(text || "").trim();
  if (!raw) {
    return "";
  }
  const blocks = raw
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (blocks.length <= 1) {
    return raw;
  }
  return blocks[blocks.length - 1];
}

export function hasExplicitRefusalIntent(text) {
  const normalized = String(text || "").trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (/^(?:\[[^\]]+\]\s*)?no(?:\b|[,.!])/.test(normalized)) {
    return true;
  }
  return [
    /\bdo not\b/,
    /\bdon't\b/,
    /\bstop\b/,
    /\bcancel\b/,
    /\bnever mind\b/,
    /\bnot now\b/,
    /\bi will not approve\b/,
    /\bi won't approve\b/,
  ].some((pattern) => pattern.test(normalized));
}

export function isApprovalResponseContext(latestUserText, previousAssistantText) {
  const latest = String(latestUserText || "");
  const previous = String(previousAssistantText || "").toLowerCase();
  if (!latest && !previous) {
    return false;
  }
  if (/\[openclaw-lease-broker\]/i.test(latest)) {
    return true;
  }
  return [
    /\bapproval required\b/,
    /\bapprove\b/,
    /\bretry only\b/,
    /\bexact approved command\b/,
    /\bsudo command\b/,
    /\bopenclaw-lease-broker\b/,
  ].some((pattern) => pattern.test(previous));
}
