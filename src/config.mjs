import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ID = "openclaw-lease-broker";
export const DEFAULT_APPROVAL_INTENTS = Object.freeze(["yes", "no", "unclear"]);
const DEFAULT_HELPER_INVOKER = "sudo";

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeStringArray(value, fallback) {
  if (!Array.isArray(value)) {
    return [...fallback];
  }
  const normalized = value.map((entry) => String(entry || "").trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : [...fallback];
}

function normalizePositiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function normalizeOptionalString(value) {
  const normalized = String(value || "").trim();
  return normalized || "";
}

export function bundledHelperPath() {
  return fileURLToPath(new URL("../bin/openclaw-lease-broker-helper.mjs", import.meta.url));
}

export function defaultStoreDir(runtimeStateDir) {
  const base = normalizeOptionalString(runtimeStateDir) || path.join(process.cwd(), ".openclaw");
  return path.join(base, "plugins", PLUGIN_ID);
}

export function normalizeConfig(rawConfig, runtimeStateDir) {
  const raw = asObject(rawConfig);
  const approvalTtlSec = normalizePositiveInteger(raw.approvalTtlSec, 900);

  return {
    enabled: raw.enabled !== false,
    interceptTools: normalizeStringArray(raw.interceptTools, ["exec", "exec_command"]),
    commandFields: normalizeStringArray(raw.commandFields, ["cmd", "command"]),
    requireExplicitSudoPrefix: raw.requireExplicitSudoPrefix !== false,
    approvalIntentModel: normalizeOptionalString(raw.approvalIntentModel),
    approvalIntentChoices: [...DEFAULT_APPROVAL_INTENTS],
    approvalTtlSec,
    helperPath: normalizeOptionalString(raw.helperPath) || bundledHelperPath(),
    helperInvoker: normalizeOptionalString(raw.helperInvoker) || DEFAULT_HELPER_INVOKER,
    storeDir: normalizeOptionalString(raw.storeDir) || defaultStoreDir(runtimeStateDir),
    auditFile: normalizeOptionalString(raw.auditFile) || "audit.jsonl",
  };
}
