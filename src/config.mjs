import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ID = "openclaw-lease-broker";
export const DEFAULT_REQUEST_SOCKET_PATH = "/run/openclaw-lease-broker/request.sock";
export const DEFAULT_REVIEW_SOCKET_PATH = "/run/openclaw-lease-broker/review.sock";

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

function normalizeOptionalString(value) {
  const normalized = String(value || "").trim();
  return normalized || "";
}

export function bundledBrokerctlPath() {
  return fileURLToPath(new URL("../bin/openclaw-lease-brokerctl.mjs", import.meta.url));
}

export function normalizeConfig(rawConfig) {
  const raw = asObject(rawConfig);

  return {
    enabled: raw.enabled !== false,
    interceptTools: normalizeStringArray(raw.interceptTools, ["exec", "exec_command"]),
    commandFields: normalizeStringArray(raw.commandFields, ["cmd", "command"]),
    requireExplicitSudoPrefix: raw.requireExplicitSudoPrefix !== false,
    brokerSocketPath: normalizeOptionalString(raw.brokerSocketPath) || DEFAULT_REQUEST_SOCKET_PATH,
    brokerctlPath: normalizeOptionalString(raw.brokerctlPath) || bundledBrokerctlPath(),
  };
}

export function defaultBrokerStateDir() {
  return "/var/lib/openclaw-lease-broker";
}

export function defaultBrokerConfigPath() {
  return "/etc/openclaw-lease-broker/broker.json";
}

export function defaultReviewdConfigPath() {
  return "/etc/openclaw-lease-broker/reviewd.json";
}

export function defaultReviewdStateFile() {
  return "/var/lib/openclaw-lease-broker/reviewd/reviewd-state.json";
}

export function normalizeBrokerConfig(rawConfig = {}) {
  const raw = asObject(rawConfig);
  const approvalTtlSec = Number(raw.approvalTtlSec);
  const requesterUid = Number(raw.requesterUid);
  const requesterGid = Number(raw.requesterGid);

  return {
    requestSocketPath:
      normalizeOptionalString(raw.requestSocketPath) || DEFAULT_REQUEST_SOCKET_PATH,
    reviewSocketPath: normalizeOptionalString(raw.reviewSocketPath) || DEFAULT_REVIEW_SOCKET_PATH,
    storeDir: normalizeOptionalString(raw.storeDir) || defaultBrokerStateDir(),
    auditFile: normalizeOptionalString(raw.auditFile) || "audit.jsonl",
    approvalTtlSec: Number.isInteger(approvalTtlSec) && approvalTtlSec > 0 ? approvalTtlSec : 900,
    requesterUid: Number.isInteger(requesterUid) && requesterUid >= 0 ? requesterUid : undefined,
    requesterGid: Number.isInteger(requesterGid) && requesterGid >= 0 ? requesterGid : undefined,
  };
}

export function resolveInstallPath(...segments) {
  return path.join(...segments.filter(Boolean).map((segment) => String(segment)));
}
