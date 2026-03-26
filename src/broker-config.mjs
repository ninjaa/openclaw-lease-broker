import fs from "node:fs/promises";
import {
  defaultBrokerConfigPath,
  defaultReviewdConfigPath,
  defaultReviewdStateFile,
  normalizeBrokerConfig,
} from "./config.mjs";

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export async function loadJsonConfig(configPath) {
  const raw = await fs.readFile(configPath, "utf8");
  return asObject(JSON.parse(raw));
}

export async function loadBrokerConfig(configPath = defaultBrokerConfigPath()) {
  const config = await loadJsonConfig(configPath);
  return {
    configPath,
    ...normalizeBrokerConfig(config),
  };
}

export async function loadReviewdConfig(configPath = defaultReviewdConfigPath()) {
  const config = await loadJsonConfig(configPath);
  const transport = asObject(config.transport);
  const kind = String(transport.kind || transport.type || "").trim().toLowerCase();
  return {
    configPath,
    brokerReviewSocketPath: String(config.brokerReviewSocketPath || "").trim(),
    reviewdStateFile: String(config.reviewdStateFile || "").trim() || defaultReviewdStateFile(),
    pollIntervalMs:
      Number.isInteger(Number(config.pollIntervalMs)) && Number(config.pollIntervalMs) > 0
        ? Number(config.pollIntervalMs)
        : 5000,
    notifyCommand: Array.isArray(config.notifyCommand)
      ? config.notifyCommand.map((entry) => String(entry || "")).filter(Boolean)
      : [],
    transport:
      kind === "mattermost"
        ? {
            kind,
            baseUrl:
              String(transport.baseUrl || process.env.REVIEWD_MATTERMOST_BASE_URL || "").trim(),
            botToken:
              String(transport.botToken || process.env.REVIEWD_MATTERMOST_BOT_TOKEN || "").trim(),
            approverUserId:
              String(
                transport.approverUserId || process.env.REVIEWD_MATTERMOST_APPROVER_USER_ID || "",
              ).trim(),
            approverUsername:
              String(
                transport.approverUsername ||
                  process.env.REVIEWD_MATTERMOST_APPROVER_USERNAME ||
                  "",
              ).trim(),
            hostLabel: String(transport.hostLabel || process.env.REVIEWD_HOST_LABEL || "").trim(),
          }
        : {
            kind: "",
          },
  };
}
