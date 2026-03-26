#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const execFileAsync = promisify(execFile);

function parseArgs(argv = process.argv.slice(2)) {
  const args = [...argv];
  const parsed = {
    prefix: "/",
    libexecDir: "",
    configDir: "",
    systemdDir: "",
    stateDir: "",
    reviewStateFile: "",
    requesterUser: "openclaw",
    requesterUid: "",
    requesterGid: "",
    reviewUser: "root",
    reviewTransport: "mattermost",
    reviewMattermostBaseUrl: "",
    reviewMattermostApproverUserId: "",
    reviewMattermostApproverUsername: "",
    reviewHostLabel: "",
    printOnly: false,
  };

  while (args.length > 0) {
    const token = String(args.shift() || "").trim();
    if (!token) {
      continue;
    }
    switch (token) {
      case "--prefix":
        parsed.prefix = String(args.shift() || "").trim() || "/";
        break;
      case "--libexec-dir":
        parsed.libexecDir = String(args.shift() || "").trim();
        break;
      case "--config-dir":
        parsed.configDir = String(args.shift() || "").trim();
        break;
      case "--systemd-dir":
        parsed.systemdDir = String(args.shift() || "").trim();
        break;
      case "--state-dir":
        parsed.stateDir = String(args.shift() || "").trim();
        break;
      case "--review-state-file":
        parsed.reviewStateFile = String(args.shift() || "").trim();
        break;
      case "--requester-user":
        parsed.requesterUser = String(args.shift() || "").trim() || "openclaw";
        break;
      case "--requester-uid":
        parsed.requesterUid = String(args.shift() || "").trim();
        break;
      case "--requester-gid":
        parsed.requesterGid = String(args.shift() || "").trim();
        break;
      case "--review-user":
        parsed.reviewUser = String(args.shift() || "").trim() || "root";
        break;
      case "--review-transport":
        parsed.reviewTransport = String(args.shift() || "").trim().toLowerCase() || "mattermost";
        break;
      case "--review-mattermost-base-url":
        parsed.reviewMattermostBaseUrl = String(args.shift() || "").trim();
        break;
      case "--review-mattermost-approver-user-id":
        parsed.reviewMattermostApproverUserId = String(args.shift() || "").trim();
        break;
      case "--review-mattermost-approver-username":
        parsed.reviewMattermostApproverUsername = String(args.shift() || "").trim();
        break;
      case "--review-host-label":
        parsed.reviewHostLabel = String(args.shift() || "").trim();
        break;
      case "--print-only":
        parsed.printOnly = true;
        break;
      default:
        throw new Error(`unsupported argument: ${token}`);
    }
  }

  return parsed;
}

function resolveUnderPrefix(prefix, absoluteLikePath) {
  const normalizedPrefix = String(prefix || "/").trim() || "/";
  const normalized = String(absoluteLikePath || "").trim();
  if (!normalized.startsWith("/")) {
    throw new Error(`expected absolute path: ${normalized}`);
  }
  if (normalizedPrefix === "/") {
    return normalized;
  }
  return path.join(normalizedPrefix, normalized.slice(1));
}

function brokerConfigText(stateDir, requesterUid, requesterGid) {
  return `${JSON.stringify(
    {
      requestSocketPath: "/run/openclaw-lease-broker/request.sock",
      reviewSocketPath: "/run/openclaw-lease-broker/review.sock",
      storeDir: stateDir,
      auditFile: "audit.jsonl",
      approvalTtlSec: 900,
      requesterUid,
      requesterGid,
    },
    null,
    2,
  )}\n`;
}

function reviewdConfigText({
  reviewStateFile,
  reviewTransport,
  reviewMattermostBaseUrl,
  reviewMattermostApproverUserId,
  reviewMattermostApproverUsername,
  reviewHostLabel,
}) {
  return `${JSON.stringify(
    {
      brokerReviewSocketPath: "/run/openclaw-lease-broker/review.sock",
      reviewdStateFile: reviewStateFile,
      pollIntervalMs: 5000,
      notifyCommand: [],
      transport: {
        kind: reviewTransport,
        baseUrl: reviewMattermostBaseUrl,
        approverUserId: reviewMattermostApproverUserId,
        approverUsername: reviewMattermostApproverUsername,
        hostLabel: reviewHostLabel,
      },
    },
    null,
    2,
  )}\n`;
}

function brokerdUnitText(libexecDir, configDir) {
  return `[Unit]
Description=OpenClaw Lease Broker Daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${process.execPath} ${path.join(libexecDir, "bin/openclaw-lease-brokerd.mjs")} --config ${path.join(configDir, "broker.json")}
RuntimeDirectory=openclaw-lease-broker
Restart=on-failure
User=root
Group=root

[Install]
WantedBy=multi-user.target
`;
}

function reviewdUnitText(libexecDir, configDir, reviewUser) {
  return `[Unit]
Description=OpenClaw Lease Reviewd
After=openclaw-lease-brokerd.service
Requires=openclaw-lease-brokerd.service

[Service]
Type=simple
ExecStart=${process.execPath} ${path.join(libexecDir, "bin/openclaw-lease-reviewd.mjs")} --config ${path.join(configDir, "reviewd.json")}
EnvironmentFile=-${path.join(configDir, "reviewd.env")}
Restart=on-failure
User=${reviewUser}
Group=${reviewUser}

[Install]
WantedBy=multi-user.target
`;
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

async function copyRuntimeTree(targetRoot) {
  await fs.rm(targetRoot, { recursive: true, force: true });
  await ensureDir(targetRoot);
  await fs.cp(path.join(repoRoot, "bin"), path.join(targetRoot, "bin"), { recursive: true });
  await fs.cp(path.join(repoRoot, "src"), path.join(targetRoot, "src"), { recursive: true });
  await fs.copyFile(path.join(repoRoot, "package.json"), path.join(targetRoot, "package.json"));
}

async function resolveNumericId(flagValue, flagName, user, idFlag) {
  const normalized = String(flagValue || "").trim();
  if (normalized) {
    const parsed = Number(normalized);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`${flagName} must be a non-negative integer`);
    }
    return parsed;
  }

  const normalizedUser = String(user || "").trim();
  if (!normalizedUser) {
    throw new Error(`missing ${flagName} and requester user`);
  }
  const { stdout } = await execFileAsync("id", [idFlag, normalizedUser]);
  const parsed = Number(String(stdout || "").trim());
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`failed to resolve ${flagName} for ${normalizedUser}`);
  }
  return parsed;
}

async function main() {
  const args = parseArgs();
  const libexecDir =
    args.libexecDir || resolveUnderPrefix(args.prefix, "/usr/libexec/openclaw-lease-broker");
  const configDir = args.configDir || resolveUnderPrefix(args.prefix, "/etc/openclaw-lease-broker");
  const systemdDir = args.systemdDir || resolveUnderPrefix(args.prefix, "/etc/systemd/system");
  const stateDir = args.stateDir || resolveUnderPrefix(args.prefix, "/var/lib/openclaw-lease-broker");
  const reviewStateFile =
    args.reviewStateFile ||
    resolveUnderPrefix(args.prefix, "/var/lib/openclaw-lease-broker/reviewd/reviewd-state.json");
  const requesterUid = await resolveNumericId(
    args.requesterUid,
    "requester uid",
    args.requesterUser,
    "-u",
  );
  const requesterGid = await resolveNumericId(
    args.requesterGid,
    "requester gid",
    args.requesterUser,
    "-g",
  );

  const plan = {
    libexecDir,
    configDir,
    systemdDir,
    stateDir,
    reviewStateFile,
    requesterUid,
    requesterGid,
    reviewUser: args.reviewUser,
    reviewTransport: args.reviewTransport,
  };

  if (args.printOnly) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }

  await ensureDir(configDir);
  await ensureDir(systemdDir);
  await ensureDir(stateDir);
  await ensureDir(path.dirname(reviewStateFile));
  await copyRuntimeTree(libexecDir);

  await fs.writeFile(
    path.join(configDir, "broker.json"),
    brokerConfigText(stateDir, requesterUid, requesterGid),
    "utf8",
  );
  await fs.writeFile(
    path.join(configDir, "reviewd.json"),
    reviewdConfigText({
      reviewStateFile,
      reviewTransport: args.reviewTransport,
      reviewMattermostBaseUrl: args.reviewMattermostBaseUrl,
      reviewMattermostApproverUserId: args.reviewMattermostApproverUserId,
      reviewMattermostApproverUsername: args.reviewMattermostApproverUsername,
      reviewHostLabel: args.reviewHostLabel,
    }),
    "utf8",
  );
  const reviewdEnvLines = ["# REVIEWD_MATTERMOST_BOT_TOKEN=..."];
  if (process.env.REVIEWD_MATTERMOST_BOT_TOKEN) {
    reviewdEnvLines.push(
      `REVIEWD_MATTERMOST_BOT_TOKEN=${String(process.env.REVIEWD_MATTERMOST_BOT_TOKEN)}`,
    );
  }
  await fs.writeFile(path.join(configDir, "reviewd.env"), `${reviewdEnvLines.join("\n")}\n`, "utf8");
  await fs.writeFile(
    path.join(systemdDir, "openclaw-lease-brokerd.service"),
    brokerdUnitText(libexecDir, configDir),
    "utf8",
  );
  await fs.writeFile(
    path.join(systemdDir, "openclaw-lease-reviewd.service"),
    reviewdUnitText(libexecDir, configDir, args.reviewUser),
    "utf8",
  );

  process.stdout.write(
    [
      "Installed OpenClaw lease broker host assets.",
      `libexec: ${libexecDir}`,
      `config: ${configDir}`,
      `systemd: ${systemdDir}`,
      `state: ${stateDir}`,
      "Next steps:",
      "  systemctl daemon-reload",
      "  systemctl enable --now openclaw-lease-brokerd.service",
      "  systemctl enable --now openclaw-lease-reviewd.service",
    ].join("\n") + "\n",
  );
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[openclaw-lease-broker-install-host] ${message}\n`);
  process.exitCode = 1;
});
