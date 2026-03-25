import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_POLL_MS = 25;
const DEFAULT_LOCK_STALE_MS = 30000;

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadJsonArray(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function loadJsonLines(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function writeJsonAtomic(filePath, value) {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, filePath);
}

async function appendJsonLine(filePath, value) {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

function clone(value) {
  return structuredClone(value);
}

function findRequestById(requests, requestId) {
  return requests.find((request) => request.requestId === requestId);
}

function findLeaseById(leases, leaseId) {
  return leases.find((lease) => lease.leaseId === leaseId);
}

function filterSessionRequests(requests, sessionKey, states = ["pending", "approved", "denied"]) {
  const allowedStates = Array.isArray(states) && states.length > 0 ? new Set(states) : null;
  const matching = requests.filter((request) => {
    if (request.sessionKey !== (sessionKey || "")) {
      return false;
    }
    if (allowedStates && !allowedStates.has(request.state)) {
      return false;
    }
    return true;
  });
  matching.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  return matching;
}

function findPendingRequest(requests, { sessionKey, toolName, targetHash }) {
  return requests.find(
    (request) =>
      request.state === "pending" &&
      request.sessionKey === (sessionKey || "") &&
      request.toolName === (toolName || "") &&
      request.targetHash === targetHash,
  );
}

function expireActiveLeases(leases, now) {
  let changed = false;
  for (const lease of leases) {
    if (lease.state !== "active") {
      continue;
    }
    if (typeof lease.expiresAt === "number" && lease.expiresAt <= now) {
      lease.state = "expired";
      lease.updatedAt = now;
      changed = true;
    }
  }
  return changed;
}

async function clearStaleLock(lockPath, staleMs) {
  try {
    const stat = await fs.stat(lockPath);
    if (Date.now() - stat.mtimeMs < staleMs) {
      return false;
    }
    await fs.rm(lockPath, { recursive: true, force: true });
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function withDirectoryLock(
  lockPath,
  fn,
  {
    timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    pollMs = DEFAULT_LOCK_POLL_MS,
    staleMs = DEFAULT_LOCK_STALE_MS,
  } = {},
) {
  const startedAt = Date.now();
  while (true) {
    try {
      await fs.mkdir(lockPath);
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        throw error;
      }
      await clearStaleLock(lockPath, staleMs);
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`timed out waiting for lease broker state lock: ${lockPath}`);
      }
      await sleep(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    await fs.rm(lockPath, { recursive: true, force: true });
  }
}

export class JsonLeaseBrokerState {
  constructor({ dir, auditFileName = "audit.jsonl", logger, now = () => Date.now() }) {
    this.dir = dir;
    this.logger = logger;
    this.now = now;
    this.requestsPath = path.join(dir, "requests.json");
    this.leasesPath = path.join(dir, "leases.json");
    this.auditPath = path.join(dir, auditFileName);
    this.lockPath = path.join(dir, ".state.lock");
    this.requests = [];
    this.leases = [];
    this.sessionNotes = new Map();
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    await this.loadSnapshot();
  }

  setCache(snapshot) {
    this.requests = clone(snapshot.requests);
    this.leases = clone(snapshot.leases);
  }

  async readSnapshot() {
    const [requests, leases] = await Promise.all([
      loadJsonArray(this.requestsPath),
      loadJsonArray(this.leasesPath),
    ]);
    return { requests, leases };
  }

  async loadSnapshot() {
    const snapshot = await this.readSnapshot();
    this.setCache(snapshot);
    return snapshot;
  }

  async withLockedState(mutator) {
    await fs.mkdir(this.dir, { recursive: true });
    return await withDirectoryLock(this.lockPath, async () => {
      const snapshot = await this.readSnapshot();
      const outcome = (await mutator(snapshot)) || {};
      if (outcome.changedRequests) {
        await writeJsonAtomic(this.requestsPath, snapshot.requests);
      }
      if (outcome.changedLeases) {
        await writeJsonAtomic(this.leasesPath, snapshot.leases);
      }
      const auditEvents = Array.isArray(outcome.auditEvents) ? outcome.auditEvents : [];
      for (const event of auditEvents) {
        await appendJsonLine(this.auditPath, event);
      }
      this.setCache(snapshot);
      return outcome.result === undefined ? undefined : clone(outcome.result);
    });
  }

  createAuditEvent(eventType, details = {}) {
    return {
      eventId: `evt_${randomUUID()}`,
      eventType,
      recordedAt: this.now(),
      ...details,
    };
  }

  snapshot() {
    return {
      requests: clone(this.requests),
      leases: clone(this.leases),
    };
  }

  listRequests() {
    return clone(this.requests);
  }

  async listRequestsFresh() {
    const snapshot = await this.loadSnapshot();
    return clone(snapshot.requests);
  }

  listSessionRequests(sessionKey, states = ["pending", "approved", "denied"]) {
    return clone(filterSessionRequests(this.requests, sessionKey, states));
  }

  async listSessionRequestsFresh(sessionKey, states = ["pending", "approved", "denied"]) {
    const snapshot = await this.loadSnapshot();
    return clone(filterSessionRequests(snapshot.requests, sessionKey, states));
  }

  async listPendingRequestsFresh() {
    const snapshot = await this.loadSnapshot();
    const pending = snapshot.requests
      .filter((request) => request.state === "pending")
      .sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    return clone(pending);
  }

  async getLatestSessionRequestFresh(sessionKey) {
    const requests = await this.listSessionRequestsFresh(sessionKey, ["pending", "approved", "denied"]);
    return requests[0];
  }

  findSessionRequest(sessionKey, toolName, targetHash, states = ["pending", "approved", "denied"]) {
    return this.listSessionRequests(sessionKey, states).find(
      (request) => request.toolName === (toolName || "") && request.targetHash === targetHash,
    );
  }

  async findSessionRequestFresh(
    sessionKey,
    toolName,
    targetHash,
    states = ["pending", "approved", "denied"],
  ) {
    const requests = await this.listSessionRequestsFresh(sessionKey, states);
    return requests.find(
      (request) => request.toolName === (toolName || "") && request.targetHash === targetHash,
    );
  }

  listLeases() {
    return clone(this.leases);
  }

  getRequestById(requestId) {
    const request = findRequestById(this.requests, requestId);
    return request ? clone(request) : undefined;
  }

  async getRequestByIdFresh(requestId) {
    const snapshot = await this.loadSnapshot();
    const request = findRequestById(snapshot.requests, requestId);
    return request ? clone(request) : undefined;
  }

  getLeaseById(leaseId) {
    const lease = findLeaseById(this.leases, leaseId);
    return lease ? clone(lease) : undefined;
  }

  async getLeaseByIdFresh(leaseId) {
    const snapshot = await this.loadSnapshot();
    const lease = findLeaseById(snapshot.leases, leaseId);
    return lease ? clone(lease) : undefined;
  }

  async recordAudit(eventType, details = {}) {
    const event = this.createAuditEvent(eventType, details);
    await appendJsonLine(this.auditPath, event);
    return event;
  }

  async listAuditEventsFresh() {
    return await loadJsonLines(this.auditPath);
  }

  noteSession(sessionKey, message) {
    const normalizedSessionKey = String(sessionKey || "").trim();
    const normalizedMessage = String(message || "").trim();
    if (!normalizedSessionKey || !normalizedMessage) {
      return;
    }
    const current = this.sessionNotes.get(normalizedSessionKey) || [];
    current.push(normalizedMessage);
    this.sessionNotes.set(normalizedSessionKey, current);
  }

  consumeSessionNote(sessionKey) {
    const normalizedSessionKey = String(sessionKey || "").trim();
    if (!normalizedSessionKey) {
      return "";
    }
    const messages = this.sessionNotes.get(normalizedSessionKey) || [];
    this.sessionNotes.delete(normalizedSessionKey);
    return messages.join("\n");
  }

  async upsertPendingRequest({
    sessionKey,
    toolName,
    rawCommand,
    sudoCommand,
    targetCommand,
    targetHash,
    reason,
    riskLevel,
  }) {
    return await this.withLockedState((snapshot) => {
      const existing = findPendingRequest(snapshot.requests, { sessionKey, toolName, targetHash });
      const now = this.now();
      if (existing) {
        existing.rawCommand = rawCommand;
        existing.sudoCommand = sudoCommand;
        existing.targetCommand = targetCommand;
        existing.reason = reason || existing.reason || "";
        existing.riskLevel = riskLevel || existing.riskLevel || "high";
        existing.updatedAt = now;
        return {
          changedRequests: true,
          result: existing,
        };
      }

      const request = {
        requestId: `req_${randomUUID()}`,
        sessionKey: String(sessionKey || "").trim(),
        toolName: String(toolName || "").trim(),
        rawCommand,
        sudoCommand,
        targetCommand,
        targetHash,
        reason: String(reason || "").trim(),
        riskLevel: String(riskLevel || "").trim() || "high",
        summary: "",
        expectedEffect: "",
        riskNote: "",
        surpriseNote: "",
        state: "pending",
        lastIntentMessageHash: "",
        createdAt: now,
        updatedAt: now,
      };
      snapshot.requests.push(request);
      return {
        changedRequests: true,
        result: request,
        auditEvents: [
          this.createAuditEvent("request_created", {
            requestId: request.requestId,
            actor: "plugin:openclaw-lease-broker",
            details: {
              sessionKey: request.sessionKey,
              toolName: request.toolName,
              targetHash: request.targetHash,
            },
          }),
        ],
      };
    });
  }

  async recordRequestIntentHash(requestId, intentHash) {
    return await this.withLockedState((snapshot) => {
      const request = findRequestById(snapshot.requests, requestId);
      if (!request) {
        throw new Error(`unknown request: ${requestId}`);
      }
      request.lastIntentMessageHash = String(intentHash || "").trim();
      request.updatedAt = this.now();
      return {
        changedRequests: true,
        result: request,
      };
    });
  }

  async pruneExpiredLeases(now = this.now()) {
    return await this.withLockedState((snapshot) => {
      const changedLeases = expireActiveLeases(snapshot.leases, now);
      return {
        changedLeases,
        result: changedLeases,
      };
    });
  }

  async findMatchingActiveLease({ sessionKey, toolName, targetHash }) {
    return await this.withLockedState((snapshot) => {
      const changedLeases = expireActiveLeases(snapshot.leases, this.now());
      const lease = snapshot.leases.find((candidate) => {
        if (
          candidate.state !== "active" ||
          candidate.sessionKey !== (sessionKey || "") ||
          candidate.toolName !== (toolName || "")
        ) {
          return false;
        }
        return candidate.targetHash === targetHash;
      });
      return {
        changedLeases,
        result: lease,
      };
    });
  }

  async findLatestMatchingRequestFresh({
    sessionKey,
    toolName,
    targetHash,
    states = ["pending", "approved", "denied"],
  }) {
    const requests = await this.listSessionRequestsFresh(sessionKey, states);
    return requests.find(
      (request) => request.toolName === (toolName || "") && request.targetHash === targetHash,
    );
  }

  async grantLease({ requestId, ttlSec, actor }) {
    return await this.withLockedState((snapshot) => {
      const request = findRequestById(snapshot.requests, requestId);
      if (!request) {
        throw new Error(`unknown request: ${requestId}`);
      }

      const now = this.now();
      const changedLeases = expireActiveLeases(snapshot.leases, now);
      request.state = "approved";
      request.updatedAt = now;

      const existingLease = snapshot.leases.find(
        (lease) => lease.requestId === request.requestId && lease.state === "active",
      );
      if (existingLease) {
        return {
          changedRequests: true,
          changedLeases,
          result: { request, lease: existingLease },
        };
      }

      const lease = {
        leaseId: `lease_${randomUUID()}`,
        requestId: request.requestId,
        sessionKey: request.sessionKey,
        toolName: request.toolName,
        sudoCommand: request.sudoCommand,
        targetCommand: request.targetCommand,
        targetHash: request.targetHash,
        remainingUses: 1,
        expiresAt: now + ttlSec * 1000,
        state: "active",
        grantedBy: actor,
        grantSourceId: "",
        createdAt: now,
        updatedAt: now,
      };

      snapshot.leases.push(lease);
      return {
        changedRequests: true,
        changedLeases: true,
        result: { request, lease },
        auditEvents: [
          this.createAuditEvent("lease_granted", {
            requestId: request.requestId,
            leaseId: lease.leaseId,
            actor,
            details: {
              leaseType: "exact",
              expiresAt: lease.expiresAt,
            },
          }),
        ],
      };
    });
  }

  async denyRequest(requestId, actor) {
    return await this.withLockedState((snapshot) => {
      const request = findRequestById(snapshot.requests, requestId);
      if (!request) {
        throw new Error(`unknown request: ${requestId}`);
      }
      if (request.state === "denied") {
        return { result: request };
      }
      request.state = "denied";
      request.updatedAt = this.now();
      return {
        changedRequests: true,
        result: request,
        auditEvents: [
          this.createAuditEvent("request_denied", {
            requestId: request.requestId,
            actor,
          }),
        ],
      };
    });
  }

  async annotateRequest(
    requestId,
    {
      summary = "",
      expectedEffect = "",
      riskNote = "",
      surpriseNote = "",
      actor = "reviewd:annotate",
    } = {},
  ) {
    return await this.withLockedState((snapshot) => {
      const request = findRequestById(snapshot.requests, requestId);
      if (!request) {
        throw new Error(`unknown request: ${requestId}`);
      }
      request.summary = String(summary || "").trim();
      request.expectedEffect = String(expectedEffect || "").trim();
      request.riskNote = String(riskNote || "").trim();
      request.surpriseNote = String(surpriseNote || "").trim();
      request.updatedAt = this.now();
      return {
        changedRequests: true,
        result: request,
        auditEvents: [
          this.createAuditEvent("request_annotated", {
            requestId: request.requestId,
            actor,
          }),
        ],
      };
    });
  }

  async revokeLease(leaseId, actor) {
    return await this.withLockedState((snapshot) => {
      const lease = findLeaseById(snapshot.leases, leaseId);
      if (!lease) {
        throw new Error(`unknown lease: ${leaseId}`);
      }
      if (lease.state === "revoked") {
        return { result: lease };
      }
      lease.state = "revoked";
      lease.updatedAt = this.now();
      return {
        changedLeases: true,
        result: lease,
        auditEvents: [
          this.createAuditEvent("lease_revoked", {
            requestId: lease.requestId,
            leaseId: lease.leaseId,
            actor,
          }),
        ],
      };
    });
  }

  async markLeaseUsed(leaseId, actor) {
    return await this.withLockedState((snapshot) => {
      const changedLeases = expireActiveLeases(snapshot.leases, this.now());
      const lease = findLeaseById(snapshot.leases, leaseId);
      if (!lease || lease.state !== "active") {
        return {
          changedLeases,
          result: undefined,
        };
      }

      lease.updatedAt = this.now();
      const usesLeft = Number(lease.remainingUses);
      if (!Number.isFinite(usesLeft) || usesLeft <= 1) {
        lease.remainingUses = 0;
        lease.state = "used";
      } else {
        lease.remainingUses = usesLeft - 1;
      }

      return {
        changedLeases: true,
        result: lease,
        auditEvents: [
          this.createAuditEvent("lease_used", {
            requestId: lease.requestId,
            leaseId: lease.leaseId,
            actor,
          }),
        ],
      };
    });
  }
}
