import net from "node:net";
import {
  createRequestFrame,
  decodeFrame,
  decodeStreamChunk,
  encodeFrame,
  FRAME_TYPE_ERROR,
  FRAME_TYPE_RESULT,
  FRAME_TYPE_STDERR,
  FRAME_TYPE_STDOUT,
} from "./protocol.mjs";

function noop() {}

export class BrokerClient {
  constructor({ socketPath }) {
    this.socketPath = String(socketPath || "").trim();
  }

  async request(action, params = {}) {
    const frame = createRequestFrame(action, params);
    const socket = await this.connect();
    return await new Promise((resolve, reject) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) {
          return;
        }
        const line = buffer.slice(0, newlineIndex);
        const response = decodeFrame(line);
        socket.end();
        if (response.type === FRAME_TYPE_ERROR) {
          reject(new Error(response.error || "unknown broker error"));
          return;
        }
        resolve(response.result);
      });
      socket.on("error", reject);
      socket.write(encodeFrame(frame));
    });
  }

  async execLease({
    leaseId,
    sessionKey,
    stdout = process.stdout,
    stderr = process.stderr,
  }) {
    const frame = createRequestFrame("exec_lease", { leaseId, sessionKey });
    const socket = await this.connect();
    return await new Promise((resolve, reject) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        while (buffer.includes("\n")) {
          const newlineIndex = buffer.indexOf("\n");
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          if (!line.trim()) {
            continue;
          }
          const response = decodeFrame(line);
          if (response.type === FRAME_TYPE_STDOUT) {
            stdout.write(decodeStreamChunk(response));
            continue;
          }
          if (response.type === FRAME_TYPE_STDERR) {
            stderr.write(decodeStreamChunk(response));
            continue;
          }
          socket.end();
          if (response.type === FRAME_TYPE_ERROR) {
            reject(new Error(response.error || "unknown broker error"));
            return;
          }
          resolve(Number(response?.result?.exitCode ?? 1));
          return;
        }
      });
      socket.on("error", reject);
      socket.write(encodeFrame(frame));
    });
  }

  async connect() {
    if (!this.socketPath) {
      throw new Error("missing broker socket path");
    }
    return await new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath, () => resolve(socket));
      socket.once("error", reject);
    });
  }
}

export async function requestBroker(socketPath, action, params = {}) {
  const client = new BrokerClient({ socketPath });
  return await client.request(action, params);
}

export async function execBrokerLease(params, handlers = {}) {
  const client = new BrokerClient({ socketPath: params?.socketPath });
  return await client.execLease({
    leaseId: params?.leaseId,
    sessionKey: params?.sessionKey,
    stdout: handlers.stdout || process.stdout,
    stderr: handlers.stderr || process.stderr,
  });
}

export function createNullWritable() {
  return {
    write: noop,
  };
}
