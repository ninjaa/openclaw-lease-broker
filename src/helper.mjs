import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseSupportedSudoCommand } from "./command.mjs";
import { JsonLeaseBrokerState } from "./state.mjs";

export const HELPER_ACTION_EXEC = "exec";
export const DEFAULT_HELPER_CONFIG_PATH = "/etc/openclaw-lease-broker/helper.json";
const HELPER_LOG_PREFIX = "openclaw-lease-broker-helper";

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function noop() {}

export function shellEscape(value) {
  return `'${String(value || "").replace(/'/g, `'\"'\"'`)}'`;
}

export function stripBrokeredSudoPrefix(command) {
  const parsed = parseSupportedSudoCommand(command);
  if (!parsed) {
    throw new Error("supported helper execution requires plain `sudo <command>` or `sudo -n <command>`");
  }
  return parsed.targetCommand;
}

export function buildHelperInvocation({ helperInvoker = "sudo", helperPath, leaseId }) {
  const invoker = String(helperInvoker || "").trim();
  const executable = String(helperPath || "").trim();
  const normalizedLeaseId = String(leaseId || "").trim();
  if (!invoker) {
    throw new Error("missing helper invoker");
  }
  if (!executable) {
    throw new Error("missing helper path");
  }
  if (!normalizedLeaseId) {
    throw new Error("missing lease id");
  }
  return `${invoker} ${shellEscape(executable)} ${HELPER_ACTION_EXEC} --lease-id ${shellEscape(normalizedLeaseId)}`;
}

export function parseHelperArgs(argv = process.argv.slice(2)) {
  const args = Array.isArray(argv) ? [...argv] : [];
  const action = String(args.shift() || "").trim();
  const parsed = { action, leaseId: "" };
  while (args.length > 0) {
    const token = String(args.shift() || "").trim();
    if (!token) {
      continue;
    }
    if (token === "--lease-id") {
      parsed.leaseId = String(args.shift() || "").trim();
      continue;
    }
    throw new Error(`unsupported helper argument: ${token}`);
  }
  if (parsed.action !== HELPER_ACTION_EXEC) {
    throw new Error(`unsupported helper action: ${parsed.action || "<missing>"}`);
  }
  if (!parsed.leaseId) {
    throw new Error("missing --lease-id");
  }
  return parsed;
}

export function resolveHelperConfigPath(env = process.env) {
  const configured = String(env?.OPENCLAW_LEASE_BROKER_HELPER_CONFIG || "").trim();
  return configured || DEFAULT_HELPER_CONFIG_PATH;
}

export async function loadHelperConfig(configPath = resolveHelperConfigPath()) {
  const raw = await fs.readFile(configPath, "utf8");
  const parsed = asObject(JSON.parse(raw));
  const storeDir = String(parsed.storeDir || "").trim();
  if (!storeDir) {
    throw new Error(`helper config is missing storeDir: ${configPath}`);
  }
  return {
    configPath,
    storeDir,
  };
}

function resolveLogger(logger = {}) {
  return {
    debug: typeof logger.debug === "function" ? logger.debug.bind(logger) : noop,
    info: typeof logger.info === "function" ? logger.info.bind(logger) : noop,
    warn: typeof logger.warn === "function" ? logger.warn.bind(logger) : noop,
    error: typeof logger.error === "function" ? logger.error.bind(logger) : noop,
  };
}

export async function loadApprovedExecution({
  leaseId,
  helperConfigPath = resolveHelperConfigPath(),
  env = process.env,
  uid = typeof process.getuid === "function" ? process.getuid() : undefined,
  now = () => Date.now(),
}) {
  if (uid !== 0) {
    throw new Error("helper must run as root");
  }

  const normalizedLeaseId = String(leaseId || "").trim();
  if (!normalizedLeaseId) {
    throw new Error("missing lease id");
  }

  const config = await loadHelperConfig(helperConfigPath || resolveHelperConfigPath(env));
  const state = new JsonLeaseBrokerState({
    dir: config.storeDir,
    logger: resolveLogger(),
    now,
  });
  await state.init();
  await state.pruneExpiredLeases();
  const lease = await state.getLeaseByIdFresh(normalizedLeaseId);
  if (!lease) {
    throw new Error(`unknown lease: ${normalizedLeaseId}`);
  }
  if (lease.state !== "active") {
    throw new Error(`lease is not active: ${normalizedLeaseId}`);
  }
  if (!lease.targetCommand) {
    throw new Error(`lease is missing target command: ${normalizedLeaseId}`);
  }

  return {
    configPath: config.configPath,
    storeDir: config.storeDir,
    lease,
    targetCommand: lease.targetCommand,
  };
}

export async function consumeApprovedLease({
  storeDir,
  leaseId,
  actor = `helper:${HELPER_LOG_PREFIX}`,
  now = () => Date.now(),
}) {
  const state = new JsonLeaseBrokerState({
    dir: storeDir,
    logger: resolveLogger(),
    now,
  });
  await state.init();
  return await state.markLeaseUsed(leaseId, actor);
}

export function spawnShellCommand(command, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl("/bin/sh", ["-lc", String(command || "")], {
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (typeof code === "number") {
        resolve(code);
        return;
      }
      if (signal) {
        resolve(128);
        return;
      }
      resolve(1);
    });
  });
}

export async function executeApprovedLease(
  { leaseId, helperConfigPath = resolveHelperConfigPath(), env = process.env },
  {
    uid = typeof process.getuid === "function" ? process.getuid() : undefined,
    now = () => Date.now(),
    runCommand = spawnShellCommand,
  } = {},
) {
  const execution = await loadApprovedExecution({
    leaseId,
    helperConfigPath,
    env,
    uid,
    now,
  });
  const consumedLease = await consumeApprovedLease({
    storeDir: execution.storeDir,
    leaseId,
    now,
  });
  if (!consumedLease) {
    throw new Error(`lease is not active: ${leaseId}`);
  }
  return await runCommand(execution.targetCommand);
}
