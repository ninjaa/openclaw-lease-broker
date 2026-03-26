#!/usr/bin/env node

import { DEFAULT_REQUEST_SOCKET_PATH, DEFAULT_REVIEW_SOCKET_PATH } from "../src/config.mjs";
import { BrokerClient } from "../src/broker-client.mjs";
import { consumeExecAuthFile } from "../src/exec-auth.mjs";

function parseArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  const command = String(args.shift() || "").trim();
  const parsed = {
    command,
    socketPath: "",
    requestId: "",
    leaseId: "",
    sessionKey: "",
    authFile: "",
    actor: "",
    ttlSec: "",
    json: false,
    states: [],
  };

  while (args.length > 0) {
    const token = String(args.shift() || "").trim();
    if (!token) {
      continue;
    }
    switch (token) {
      case "--socket":
        parsed.socketPath = String(args.shift() || "").trim();
        break;
      case "--request-id":
        parsed.requestId = String(args.shift() || "").trim();
        break;
      case "--lease-id":
        parsed.leaseId = String(args.shift() || "").trim();
        break;
      case "--session-key":
        parsed.sessionKey = String(args.shift() || "").trim();
        break;
      case "--auth-file":
        parsed.authFile = String(args.shift() || "").trim();
        break;
      case "--actor":
        parsed.actor = String(args.shift() || "").trim();
        break;
      case "--ttl-sec":
        parsed.ttlSec = String(args.shift() || "").trim();
        break;
      case "--state":
        parsed.states.push(String(args.shift() || "").trim());
        break;
      case "--json":
        parsed.json = true;
        break;
      default:
        throw new Error(`unsupported argument: ${token}`);
    }
  }

  return parsed;
}

function defaultSocketPath(command) {
  if (command === "exec") {
    return DEFAULT_REQUEST_SOCKET_PATH;
  }
  return DEFAULT_REVIEW_SOCKET_PATH;
}

function print(value, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      process.stdout.write(
        `${entry.requestId} ${entry.state} ${entry.sudoCommand || entry.rawCommand || ""}\n`,
      );
    }
    return;
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const args = parseArgs();
  const socketPath = args.socketPath || defaultSocketPath(args.command);
  const client = new BrokerClient({ socketPath });

  switch (args.command) {
    case "list": {
      const result = await client.request("list_requests", {
        states: args.states.length > 0 ? args.states : ["pending"],
      });
      print(result, args.json);
      return;
    }
    case "approve": {
      if (!args.requestId) {
        throw new Error("approve requires --request-id");
      }
      const result = await client.request("approve_request", {
        requestId: args.requestId,
        actor: args.actor || "reviewer:manual",
        ttlSec: args.ttlSec ? Number(args.ttlSec) : undefined,
      });
      print(result, args.json);
      return;
    }
    case "deny": {
      if (!args.requestId) {
        throw new Error("deny requires --request-id");
      }
      const result = await client.request("deny_request", {
        requestId: args.requestId,
        actor: args.actor || "reviewer:manual",
      });
      print(result, args.json);
      return;
    }
    case "revoke": {
      if (!args.leaseId) {
        throw new Error("revoke requires --lease-id");
      }
      const result = await client.request("revoke_lease", {
        leaseId: args.leaseId,
        actor: args.actor || "reviewer:manual",
      });
      print(result, args.json);
      return;
    }
    case "exec": {
      if (args.authFile) {
        const auth = await consumeExecAuthFile(args.authFile);
        args.leaseId = auth.leaseId;
        args.sessionKey = auth.sessionKey;
      }
      if (!args.leaseId || !args.sessionKey) {
        throw new Error("exec requires --auth-file or both --lease-id and --session-key");
      }
      const exitCode = await client.execLease({
        leaseId: args.leaseId,
        sessionKey: args.sessionKey,
      });
      process.exitCode = Number.isInteger(exitCode) ? exitCode : 1;
      return;
    }
    default:
      throw new Error(`unsupported command: ${args.command || "<missing>"}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[openclaw-lease-brokerctl] ${message}\n`);
  process.exitCode = 1;
});
