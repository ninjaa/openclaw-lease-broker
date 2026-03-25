#!/usr/bin/env node

import { loadBrokerConfig } from "../src/broker-config.mjs";
import { LeaseBrokerServer } from "../src/broker-server.mjs";

function parseArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  const parsed = {
    configPath: "",
  };

  while (args.length > 0) {
    const token = String(args.shift() || "").trim();
    if (!token) {
      continue;
    }
    switch (token) {
      case "--config":
        parsed.configPath = String(args.shift() || "").trim();
        break;
      default:
        throw new Error(`unsupported argument: ${token}`);
    }
  }

  return parsed;
}

async function main() {
  const args = parseArgs();
  const config = await loadBrokerConfig(args.configPath || undefined);
  const server = new LeaseBrokerServer(config);
  await server.start();

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[openclaw-lease-brokerd] ${message}\n`);
  process.exitCode = 1;
});
