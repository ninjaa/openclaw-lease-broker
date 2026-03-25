import fs from "node:fs/promises";
import {
  defaultBrokerConfigPath,
  defaultReviewdConfigPath,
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
  return {
    configPath,
    brokerReviewSocketPath: String(config.brokerReviewSocketPath || "").trim(),
    pollIntervalMs:
      Number.isInteger(Number(config.pollIntervalMs)) && Number(config.pollIntervalMs) > 0
        ? Number(config.pollIntervalMs)
        : 5000,
    notifyCommand: Array.isArray(config.notifyCommand)
      ? config.notifyCommand.map((entry) => String(entry || "")).filter(Boolean)
      : [],
  };
}
