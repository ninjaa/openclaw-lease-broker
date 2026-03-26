#!/usr/bin/env node

import { DEFAULT_REVIEW_SOCKET_PATH } from "../src/config.mjs";
import { loadReviewdConfig } from "../src/broker-config.mjs";
import { runReviewCycle } from "../src/reviewd.mjs";

function parseArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  const parsed = {
    once: false,
    configPath: "",
    reviewSocketPath: "",
  };

  while (args.length > 0) {
    const token = String(args.shift() || "").trim();
    if (!token) {
      continue;
    }
    switch (token) {
      case "--once":
        parsed.once = true;
        break;
      case "--config":
        parsed.configPath = String(args.shift() || "").trim();
        break;
      case "--socket":
        parsed.reviewSocketPath = String(args.shift() || "").trim();
        break;
      default:
        throw new Error(`unsupported argument: ${token}`);
    }
  }

  return parsed;
}

async function main() {
  const args = parseArgs();
  const config = args.configPath ? await loadReviewdConfig(args.configPath) : null;
  const reviewSocketPath =
    args.reviewSocketPath || config?.brokerReviewSocketPath || DEFAULT_REVIEW_SOCKET_PATH;
  const pollIntervalMs = Number(config?.pollIntervalMs || 5000);
  const notifyCommand = config?.notifyCommand || [];
  const reviewdStateFile = config?.reviewdStateFile || "";
  const transport = config?.transport || { kind: "" };

  const runOnce = async () => {
    await runReviewCycle({
      reviewSocketPath,
      reviewdStateFile,
      notifyCommand,
      transport,
    });
  };

  if (args.once) {
    await runOnce();
    return;
  }

  while (true) {
    await runOnce();
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[openclaw-lease-reviewd] ${message}\n`);
  process.exitCode = 1;
});
