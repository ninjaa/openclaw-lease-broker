import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

const EXEC_AUTH_FILE_PREFIX = "openclaw-lease-broker-exec";
const DEFAULT_STALE_FILE_MS = 60 * 60 * 1000;

function normalizeString(value) {
  return String(value || "").trim();
}

function defaultExecAuthRoot() {
  const runtimeDir = normalizeString(process.env.XDG_RUNTIME_DIR);
  if (runtimeDir) {
    return path.join(runtimeDir, "openclaw-lease-broker");
  }
  return path.join(os.tmpdir(), "openclaw-lease-broker");
}

async function ensureExecAuthDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
}

async function pruneStaleExecAuthFiles(dirPath, maxAgeMs = DEFAULT_STALE_FILE_MS) {
  let entries = [];
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }

  const cutoff = Date.now() - maxAgeMs;
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isFile() || !entry.name.startsWith(`${EXEC_AUTH_FILE_PREFIX}.`)) {
        return;
      }
      const filePath = path.join(dirPath, entry.name);
      try {
        const stat = await fs.stat(filePath);
        if (stat.mtimeMs < cutoff) {
          await fs.rm(filePath, { force: true });
        }
      } catch (error) {
        if (error?.code !== "ENOENT") {
          throw error;
        }
      }
    }),
  );
}

export async function createExecAuthFile({
  leaseId,
  sessionKey,
  dir = path.join(defaultExecAuthRoot(), "exec-auth"),
} = {}) {
  const normalizedLeaseId = normalizeString(leaseId);
  const normalizedSessionKey = normalizeString(sessionKey);
  if (!normalizedLeaseId) {
    throw new Error("missing lease id");
  }
  if (!normalizedSessionKey) {
    throw new Error("missing session key");
  }

  const targetDir = normalizeString(dir) || path.join(defaultExecAuthRoot(), "exec-auth");
  await ensureExecAuthDir(targetDir);
  await pruneStaleExecAuthFiles(targetDir);

  const filePath = path.join(targetDir, `${EXEC_AUTH_FILE_PREFIX}.${process.pid}.${randomUUID()}.json`);
  const payload = JSON.stringify(
    {
      leaseId: normalizedLeaseId,
      sessionKey: normalizedSessionKey,
    },
    null,
    2,
  );
  await fs.writeFile(filePath, `${payload}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await fs.chmod(filePath, 0o400);
  return filePath;
}

export async function consumeExecAuthFile(filePath) {
  const normalizedPath = normalizeString(filePath);
  if (!normalizedPath) {
    throw new Error("missing auth file");
  }

  let raw = "";
  try {
    raw = await fs.readFile(normalizedPath, "utf8");
  } finally {
    await fs.rm(normalizedPath, { force: true });
  }

  const parsed = JSON.parse(raw);
  const leaseId = normalizeString(parsed?.leaseId);
  const sessionKey = normalizeString(parsed?.sessionKey);
  if (!leaseId || !sessionKey) {
    throw new Error("auth file missing lease id or session key");
  }

  return { leaseId, sessionKey };
}
