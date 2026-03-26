import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonLeaseBrokerState } from "./state.mjs";
import {
  createErrorFrame,
  createResultFrame,
  createStreamFrame,
  decodeFrame,
  encodeFrame,
  FRAME_TYPE_STDERR,
  FRAME_TYPE_STDOUT,
} from "./protocol.mjs";

const peerUidHelperPath = fileURLToPath(
  new URL("../bin/openclaw-lease-broker-peeruid.pl", import.meta.url),
);

function noop() {}

function resolveLogger(logger = {}) {
  return {
    debug: typeof logger.debug === "function" ? logger.debug.bind(logger) : noop,
    info: typeof logger.info === "function" ? logger.info.bind(logger) : noop,
    warn: typeof logger.warn === "function" ? logger.warn.bind(logger) : noop,
    error: typeof logger.error === "function" ? logger.error.bind(logger) : noop,
  };
}

async function ensureSocketParent(socketPath) {
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
}

async function removeSocketIfPresent(socketPath) {
  try {
    await fs.rm(socketPath, { force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

function parseStateFilter(value) {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const states = value.map((entry) => String(entry || "").trim()).filter(Boolean);
  return states.length > 0 ? states : undefined;
}

async function applySocketPermissions(socketPath, role, requesterUid, requesterGid) {
  if (role !== "request") {
    await fs.chmod(socketPath, 0o600);
    return;
  }

  if (!Number.isInteger(requesterUid) || requesterUid < 0) {
    throw new Error("missing requester uid for request socket");
  }
  if (!Number.isInteger(requesterGid) || requesterGid < 0) {
    throw new Error("missing requester gid for request socket");
  }

  const canChown =
    typeof process.getuid === "function" &&
    process.getuid() === 0;

  if (canChown) {
    await fs.chown(socketPath, requesterUid, requesterGid);
  } else if (
    typeof process.getuid === "function" &&
    typeof process.getgid === "function" &&
    (process.getuid() !== requesterUid || process.getgid() !== requesterGid)
  ) {
    throw new Error(
      `request socket owner mismatch; run broker as root or configure current uid/gid (${requesterUid}:${requesterGid})`,
    );
  }

  await fs.chmod(socketPath, 0o600);
}

async function readPeerCredentials(socket) {
  return await new Promise((resolve, reject) => {
    const child = spawn("perl", [peerUidHelperPath], {
      stdio: ["ignore", "pipe", "pipe", socket],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `failed to resolve peer credentials: ${stderr.trim() || `exit ${String(code)}`}`,
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        resolve({
          pid: Number(parsed?.pid),
          uid: Number(parsed?.uid),
          gid: Number(parsed?.gid),
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}

export class LeaseBrokerServer {
  constructor({
    requestSocketPath,
    reviewSocketPath,
    storeDir,
    auditFile = "audit.jsonl",
    approvalTtlSec = 900,
    requesterUid,
    requesterGid,
    resolvePeerCredentials = readPeerCredentials,
    logger,
    now = () => Date.now(),
  }) {
    this.logger = resolveLogger(logger);
    this.requestSocketPath = String(requestSocketPath || "").trim();
    this.reviewSocketPath = String(reviewSocketPath || "").trim();
    this.storeDir = String(storeDir || "").trim();
    this.approvalTtlSec = Number.isInteger(Number(approvalTtlSec)) ? Number(approvalTtlSec) : 900;
    this.requesterUid =
      Number.isInteger(Number(requesterUid)) && Number(requesterUid) >= 0
        ? Number(requesterUid)
        : undefined;
    this.requesterGid =
      Number.isInteger(Number(requesterGid)) && Number(requesterGid) >= 0
        ? Number(requesterGid)
        : undefined;
    this.resolvePeerCredentials =
      typeof resolvePeerCredentials === "function" ? resolvePeerCredentials : readPeerCredentials;
    this.state = new JsonLeaseBrokerState({
      dir: this.storeDir,
      auditFileName: auditFile,
      logger: this.logger,
      now,
    });
    this.requestServer = null;
    this.reviewServer = null;
  }

  async start() {
    await this.state.init();
    await Promise.all([
      this.listenOnSocket("request", this.requestSocketPath),
      this.listenOnSocket("review", this.reviewSocketPath),
    ]);
  }

  async stop() {
    await Promise.all([
      this.closeServer(this.requestServer, this.requestSocketPath),
      this.closeServer(this.reviewServer, this.reviewSocketPath),
    ]);
    this.requestServer = null;
    this.reviewServer = null;
  }

  async closeServer(server, socketPath) {
    if (!server) {
      await removeSocketIfPresent(socketPath);
      return;
    }
    await new Promise((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    await removeSocketIfPresent(socketPath);
  }

  async listenOnSocket(role, socketPath) {
    if (!socketPath) {
      throw new Error(`missing ${role} socket path`);
    }
    await ensureSocketParent(socketPath);
    await removeSocketIfPresent(socketPath);

    const server = net.createServer((socket) => {
      this.handleConnection(socket, role).catch((error) => {
        this.logger.error(`[openclaw-lease-brokerd] connection failure: ${error?.message || error}`);
        socket.destroy();
      });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    await applySocketPermissions(socketPath, role, this.requesterUid, this.requesterGid);

    if (role === "request") {
      this.requestServer = server;
    } else {
      this.reviewServer = server;
    }
  }

  async handleConnection(socket, role) {
    let buffer = "";
    let handled = false;

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1 || handled) {
        return;
      }
      handled = true;
      const line = buffer.slice(0, newlineIndex).trim();
      this.handleFrame(socket, role, line).catch((error) => {
        const frame = createErrorFrame("unknown", error);
        socket.write(encodeFrame(frame));
        socket.end();
      });
    });
  }

  async handleFrame(socket, role, line) {
    let frame;
    try {
      frame = decodeFrame(line);
    } catch (error) {
      socket.write(encodeFrame(createErrorFrame("unknown", error)));
      socket.end();
      return;
    }

    const id = String(frame?.id || "unknown");

    try {
      if (String(frame?.action || "") === "exec_lease") {
        await this.handleExecLease(socket, id, role, frame?.params || {});
        return;
      }

      const result = await this.dispatch(role, String(frame?.action || ""), frame?.params || {});
      socket.write(encodeFrame(createResultFrame(id, result)));
    } catch (error) {
      socket.write(encodeFrame(createErrorFrame(id, error)));
    }

    socket.end();
  }

  async dispatch(role, action, params) {
    if (role === "request") {
      switch (action) {
        case "submit_request":
        case "ensure_request":
          return await this.ensureRequest(params);
        case "get_session_status":
          return await this.getSessionStatus(params);
        case "get_matching_lease":
          return await this.getMatchingLease(params);
        default:
          throw new Error(`unsupported requester action: ${action || "<missing>"}`);
      }
    }

    switch (action) {
      case "list_requests":
        return await this.listRequests(params);
      case "get_request":
        return await this.getRequest(params);
      case "annotate_request":
        return await this.annotateRequest(params);
      case "approve_request":
        return await this.approveRequest(params);
      case "deny_request":
        return await this.denyRequest(params);
      case "revoke_lease":
        return await this.revokeLease(params);
      case "get_audit":
        return await this.getAudit(params);
      default:
        throw new Error(`unsupported reviewer action: ${action || "<missing>"}`);
    }
  }

  async ensureRequest(params) {
    const sessionKey = String(params?.sessionKey || "").trim();
    const toolName = String(params?.toolName || "").trim();
    const targetHash = String(params?.targetHash || "").trim();
    if (!sessionKey || !toolName || !targetHash) {
      throw new Error("ensure_request requires sessionKey, toolName, and targetHash");
    }

    const activeLease = await this.state.findMatchingActiveLease({
      sessionKey,
      toolName,
      targetHash,
    });
    if (activeLease) {
      return {
        status: "approved",
        leaseId: activeLease.leaseId,
        requestId: activeLease.requestId,
        expiresAt: activeLease.expiresAt,
      };
    }

    const latest = await this.state.findLatestMatchingRequestFresh({
      sessionKey,
      toolName,
      targetHash,
      states: ["pending", "denied"],
    });
    if (latest?.state === "denied") {
      return {
        status: "denied",
        requestId: latest.requestId,
      };
    }

    const request = await this.state.upsertPendingRequest({
      sessionKey,
      toolName,
      rawCommand: params?.rawCommand,
      sudoCommand: params?.sudoCommand,
      targetCommand: params?.targetCommand,
      targetHash,
      reason: params?.reason,
      riskLevel: params?.riskLevel || "high",
    });
    return {
      status: "pending",
      requestId: request.requestId,
    };
  }

  async getSessionStatus(params) {
    const sessionKey = String(params?.sessionKey || "").trim();
    if (!sessionKey) {
      throw new Error("get_session_status requires sessionKey");
    }
    const request = await this.state.getLatestSessionRequestFresh(sessionKey);
    if (!request) {
      return { status: "none" };
    }
    return {
      status: request.state,
      request,
    };
  }

  async getMatchingLease(params) {
    const sessionKey = String(params?.sessionKey || "").trim();
    const toolName = String(params?.toolName || "").trim();
    const targetHash = String(params?.targetHash || "").trim();
    if (!sessionKey || !toolName || !targetHash) {
      throw new Error("get_matching_lease requires sessionKey, toolName, and targetHash");
    }
    const lease = await this.state.findMatchingActiveLease({
      sessionKey,
      toolName,
      targetHash,
    });
    return lease || null;
  }

  async listRequests(params) {
    const states = parseStateFilter(params?.states);
    const requests = await this.state.listRequestsFresh();
    return requests.filter((request) => !states || states.includes(request.state));
  }

  async getRequest(params) {
    const requestId = String(params?.requestId || "").trim();
    if (!requestId) {
      throw new Error("get_request requires requestId");
    }
    const request = await this.state.getRequestByIdFresh(requestId);
    if (!request) {
      throw new Error(`unknown request: ${requestId}`);
    }
    return request;
  }

  async annotateRequest(params) {
    const requestId = String(params?.requestId || "").trim();
    if (!requestId) {
      throw new Error("annotate_request requires requestId");
    }
    return await this.state.annotateRequest(requestId, {
      summary: params?.summary,
      expectedEffect: params?.expectedEffect,
      riskNote: params?.riskNote,
      surpriseNote: params?.surpriseNote,
      actor: String(params?.actor || "").trim() || "reviewd:annotate",
    });
  }

  async approveRequest(params) {
    const requestId = String(params?.requestId || "").trim();
    if (!requestId) {
      throw new Error("approve_request requires requestId");
    }
    const ttlSec = Number(params?.ttlSec);
    return await this.state.grantLease({
      requestId,
      ttlSec: Number.isInteger(ttlSec) && ttlSec > 0 ? ttlSec : this.approvalTtlSec,
      actor: String(params?.actor || "").trim() || "reviewer:manual",
    });
  }

  async denyRequest(params) {
    const requestId = String(params?.requestId || "").trim();
    if (!requestId) {
      throw new Error("deny_request requires requestId");
    }
    return await this.state.denyRequest(
      requestId,
      String(params?.actor || "").trim() || "reviewer:manual",
    );
  }

  async revokeLease(params) {
    const leaseId = String(params?.leaseId || "").trim();
    if (!leaseId) {
      throw new Error("revoke_lease requires leaseId");
    }
    return await this.state.revokeLease(
      leaseId,
      String(params?.actor || "").trim() || "reviewer:manual",
    );
  }

  async getAudit(params) {
    const limit = Number(params?.limit);
    const events = await this.state.listAuditEventsFresh();
    if (!Number.isInteger(limit) || limit <= 0) {
      return events;
    }
    return events.slice(Math.max(0, events.length - limit));
  }

  async handleExecLease(socket, id, role, params) {
    if (role !== "request") {
      throw new Error("exec_lease is only available on the requester socket");
    }

    const peer = await this.resolvePeerCredentials(socket);
    if (peer.uid !== this.requesterUid) {
      throw new Error(`unexpected requester uid: ${String(peer.uid)}`);
    }

    const leaseId = String(params?.leaseId || "").trim();
    const sessionKey = String(params?.sessionKey || "").trim();
    if (!leaseId || !sessionKey) {
      throw new Error("exec_lease requires leaseId and sessionKey");
    }

    await this.state.pruneExpiredLeases();
    const lease = await this.state.getLeaseByIdFresh(leaseId);
    if (!lease) {
      throw new Error(`unknown lease: ${leaseId}`);
    }
    if (lease.state !== "active") {
      throw new Error(`lease is not active: ${leaseId}`);
    }
    if (lease.sessionKey !== sessionKey) {
      throw new Error(`lease does not match session: ${leaseId}`);
    }

    const consumedLease = await this.state.markLeaseUsed(leaseId, "broker:exec");
    if (!consumedLease) {
      throw new Error(`lease is not active: ${leaseId}`);
    }

    const child = spawn("/bin/sh", ["-lc", String(lease.targetCommand || "")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH || "/usr/sbin:/usr/bin:/sbin:/bin",
        HOME: process.env.HOME || "/root",
        LANG: process.env.LANG || "C.UTF-8",
      },
    });

    child.stdout.on("data", (chunk) => {
      socket.write(encodeFrame(createStreamFrame(id, FRAME_TYPE_STDOUT, chunk)));
    });

    child.stderr.on("data", (chunk) => {
      socket.write(encodeFrame(createStreamFrame(id, FRAME_TYPE_STDERR, chunk)));
    });

    child.on("error", async (error) => {
      socket.write(encodeFrame(createErrorFrame(id, error)));
      socket.end();
    });

    child.on("close", async (code, signal) => {
      const exitCode = typeof code === "number" ? code : signal ? 128 : 1;
      await this.state.recordAudit("approved_tool_result_observed", {
        requestId: lease.requestId,
        leaseId: lease.leaseId,
        actor: "broker:exec",
        details: {
          exitCode,
        },
      });
      socket.write(encodeFrame(createResultFrame(id, { exitCode })));
      socket.end();
    });
  }
}
