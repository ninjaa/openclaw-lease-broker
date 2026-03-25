export function shellEscape(value) {
  return `'${String(value || "").replace(/'/g, `'\"'\"'`)}'`;
}

export function buildBrokerctlExecCommand({
  nodePath = process.execPath,
  brokerctlPath,
  brokerSocketPath,
  leaseId,
  sessionKey,
}) {
  const executable = String(nodePath || "").trim();
  const brokerctl = String(brokerctlPath || "").trim();
  const socket = String(brokerSocketPath || "").trim();
  const normalizedLeaseId = String(leaseId || "").trim();
  const normalizedSessionKey = String(sessionKey || "").trim();

  if (!executable) {
    throw new Error("missing node executable");
  }
  if (!brokerctl) {
    throw new Error("missing brokerctl path");
  }
  if (!socket) {
    throw new Error("missing broker socket path");
  }
  if (!normalizedLeaseId) {
    throw new Error("missing lease id");
  }
  if (!normalizedSessionKey) {
    throw new Error("missing session key");
  }

  return [
    shellEscape(executable),
    shellEscape(brokerctl),
    "exec",
    "--socket",
    shellEscape(socket),
    "--lease-id",
    shellEscape(normalizedLeaseId),
    "--session-key",
    shellEscape(normalizedSessionKey),
  ].join(" ");
}
