import { randomUUID } from "node:crypto";

export const FRAME_TYPE_RESULT = "result";
export const FRAME_TYPE_ERROR = "error";
export const FRAME_TYPE_STDOUT = "stdout";
export const FRAME_TYPE_STDERR = "stderr";

export function createRequestFrame(action, params = {}) {
  return {
    id: `rpc_${randomUUID()}`,
    action: String(action || "").trim(),
    params: params && typeof params === "object" && !Array.isArray(params) ? params : {},
  };
}

export function encodeFrame(frame) {
  return `${JSON.stringify(frame)}\n`;
}

export function decodeFrame(line) {
  return JSON.parse(String(line || ""));
}

export function createResultFrame(id, result) {
  return {
    id,
    type: FRAME_TYPE_RESULT,
    ok: true,
    result,
  };
}

export function createErrorFrame(id, error) {
  return {
    id,
    type: FRAME_TYPE_ERROR,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

export function createStreamFrame(id, type, chunk) {
  return {
    id,
    type,
    data: Buffer.from(chunk || "").toString("base64"),
  };
}

export function decodeStreamChunk(frame) {
  return Buffer.from(String(frame?.data || ""), "base64");
}
