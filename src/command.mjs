import { createHash } from "node:crypto";

function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeCommandText(command) {
  return String(command || "").trim();
}

export function extractCommandInput(params, fields = ["cmd", "command"]) {
  const normalizedParams = asObject(params);
  for (const field of fields) {
    const value = normalizedParams[field];
    if (typeof value === "string" && value.trim()) {
      return {
        field,
        value: normalizeCommandText(value),
      };
    }
  }
  return {
    field: "",
    value: "",
  };
}

export function extractRequestReason(params) {
  const normalizedParams = asObject(params);
  for (const field of ["reason", "why", "justification"]) {
    const value = normalizedParams[field];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

export function hashCommand(command) {
  return `sha256:${createHash("sha256").update(String(command || ""), "utf8").digest("hex")}`;
}

export function parseSupportedSudoCommand(command) {
  const sudoCommand = normalizeCommandText(command);
  if (!sudoCommand) {
    return null;
  }
  if (!/^sudo(?:\s|$)/.test(sudoCommand)) {
    return null;
  }

  const match = sudoCommand.match(/^sudo(?:\s+-n)?(?:\s+--)?\s+([\s\S]+)$/);
  if (!match) {
    throw new Error("supported helper execution requires plain `sudo <command>` or `sudo -n <command>`");
  }

  const targetCommand = String(match[1] || "");
  if (!targetCommand.trim()) {
    throw new Error("missing target command after sudo prefix");
  }
  if (targetCommand.trimStart().startsWith("-")) {
    throw new Error("unsupported sudo option set for bundled helper");
  }

  return {
    sudoCommand,
    targetCommand,
    targetHash: hashCommand(targetCommand),
  };
}

export function detectBrokeredCommand(event, config) {
  const toolName = String(event?.toolName || "").trim();
  if (!config?.interceptTools?.includes(toolName)) {
    return null;
  }

  const commandInput = extractCommandInput(event?.params, config?.commandFields);
  const rawCommand = commandInput.value;
  if (!rawCommand) {
    return null;
  }

  if (config?.requireExplicitSudoPrefix !== false && !/^sudo(?:\s|$)/.test(rawCommand)) {
    return null;
  }

  const parsed = parseSupportedSudoCommand(rawCommand);
  if (!parsed) {
    return null;
  }

  return {
    toolName,
    commandField: commandInput.field,
    rawCommand,
    sudoCommand: parsed.sudoCommand,
    targetCommand: parsed.targetCommand,
    targetHash: parsed.targetHash,
    reason: extractRequestReason(event?.params),
    riskLevel: "high",
  };
}
