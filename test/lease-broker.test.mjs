import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import plugin, { createLeaseBroker } from "../src/index.mjs";
import { bundledHelperPath, normalizeConfig } from "../src/config.mjs";
import { executeApprovedLease } from "../src/helper.mjs";

function createFakeApi({ pluginConfig = {}, stateDir }) {
  const hooks = new Map();
  return {
    pluginConfig,
    runtime: {
      state: {
        resolveStateDir() {
          return stateDir;
        },
      },
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    on(name, handler) {
      hooks.set(name, handler);
    },
    hooks,
  };
}

async function createTempStateDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-lease-broker-"));
}

async function writeHelperConfig(storeDir) {
  const helperConfigPath = path.join(storeDir, "helper.json");
  await fs.writeFile(helperConfigPath, `${JSON.stringify({ storeDir }, null, 2)}\n`, "utf8");
  return helperConfigPath;
}

async function seedPersistedSessionTranscript({
  stateDir,
  agentId = "main",
  sessionKey,
  sessionId = "sess-main",
  assistantText,
  userText,
}) {
  const sessionsDir = path.join(stateDir, "agents", agentId, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.writeFile(
    path.join(sessionsDir, "sessions.json"),
    `${JSON.stringify({ [sessionKey]: { sessionId } })}\n`,
    "utf8",
  );
  const transcript = [
    JSON.stringify({ type: "message", message: { role: "assistant", content: assistantText } }),
    JSON.stringify({ type: "message", message: { role: "user", content: userText } }),
  ].join("\n");
  await fs.writeFile(path.join(sessionsDir, `${sessionId}.jsonl`), `${transcript}\n`, "utf8");
}

function extractHelperLeaseId(command) {
  const match = String(command || "").match(/--lease-id '([^']+)'/);
  assert.ok(match, `expected helper command to contain --lease-id: ${command}`);
  return match[1];
}

async function readAuditEvents(storeDir) {
  const auditPath = path.join(storeDir, "plugins", "openclaw-lease-broker", "audit.jsonl");
  const raw = await fs.readFile(auditPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("plugin exports expected shape", () => {
  assert.equal(plugin.id, "openclaw-lease-broker");
  assert.equal(typeof plugin.register, "function");
});

test("normalizeConfig applies helper-backed defaults", () => {
  const config = normalizeConfig({}, "/tmp/openclaw-state");
  assert.deepEqual(config.interceptTools, ["exec", "exec_command"]);
  assert.deepEqual(config.commandFields, ["cmd", "command"]);
  assert.equal(config.approvalTtlSec, 900);
  assert.equal(config.approvalIntentModel, "");
  assert.deepEqual(config.approvalIntentChoices, ["yes", "no", "unclear"]);
  assert.equal(config.helperInvoker, "sudo");
  assert.equal(config.helperPath, bundledHelperPath());
  assert.match(config.storeDir, /openclaw-lease-broker$/);
});

test("register wires core hooks", async () => {
  const stateDir = await createTempStateDir();
  const api = createFakeApi({ stateDir });
  const broker = plugin.register(api);
  await broker.stateReady;
  assert.ok(api.hooks.get("before_tool_call"));
  assert.ok(api.hooks.get("after_tool_call"));
  assert.ok(api.hooks.get("before_prompt_build"));
  assert.ok(api.hooks.get("before_agent_start"));
  assert.ok(api.hooks.get("before_message_write"));
  broker.dispose();
});

test("before_tool_call ignores non-sudo exec requests", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;
  const result = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "echo hello" },
      toolCallId: "call-non-sudo",
    },
    { sessionKey: "session-non-sudo" },
  );
  assert.equal(result, undefined);
  assert.equal(broker.state.listRequests().length, 0);
  broker.dispose();
});

test("unsupported sudo option shapes are blocked early", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;

  const result = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo -u root id" },
      toolCallId: "call-unsupported-sudo",
    },
    { sessionKey: "session-unsupported" },
  );

  assert.equal(result?.block, true);
  assert.match(result?.blockReason || "", /not supported by the bundled helper/i);
  assert.equal(broker.state.listRequests().length, 0);
  broker.dispose();
});

test("first sudo attempt blocks and stores exact target request state", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;

  const result = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: {
        cmd: "sudo systemctl restart openclaw-gateway.service",
        reason: "restart after config change",
      },
      toolCallId: "call-sudo-block",
    },
    { sessionKey: "session-sudo-block" },
  );

  assert.equal(result?.block, true);
  assert.match(result?.blockReason || "", /approval required/i);

  const request = broker.state.listRequests()[0];
  assert.equal(request.state, "pending");
  assert.equal(request.sudoCommand, "sudo systemctl restart openclaw-gateway.service");
  assert.equal(request.targetCommand, "systemctl restart openclaw-gateway.service");
  assert.equal(request.reason, "restart after config change");
  broker.dispose();
});

test("approved retry is rewritten to the bundled helper invocation", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-create-request",
    },
    { sessionKey: "session-grant" },
  );
  const request = broker.state.listRequests()[0];
  await broker.grantExactLease({
    requestId: request.requestId,
    actor: "approver:user123",
  });

  const allowResult = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-helper-rewrite",
    },
    { sessionKey: "session-grant" },
  );

  assert.match(allowResult?.params?.cmd || "", /openclaw-lease-broker-helper\.mjs/);
  assert.match(allowResult?.params?.cmd || "", /\bexec --lease-id\b/);
  broker.dispose();
});

test("helper executes the stored exact target command and consumes the lease", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;
  const helperConfigPath = await writeHelperConfig(broker.config.storeDir);

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-helper-request",
    },
    { sessionKey: "session-helper" },
  );
  const request = broker.state.listRequests()[0];
  const lease = await broker.grantExactLease({
    requestId: request.requestId,
    actor: "approver:user123",
  });

  let executedCommand = "";
  const exitCode = await executeApprovedLease(
    { leaseId: lease.leaseId, helperConfigPath },
    {
      uid: 0,
      runCommand(command) {
        executedCommand = command;
        return 0;
      },
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(executedCommand, "systemctl restart openclaw-gateway.service");
  const updatedLease = await broker.state.getLeaseByIdFresh(lease.leaseId);
  assert.equal(updatedLease?.state, "used");
  broker.dispose();
});

test("helper atomically enforces single-use under concurrent execution attempts", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;
  const helperConfigPath = await writeHelperConfig(broker.config.storeDir);

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-helper-race-request",
    },
    { sessionKey: "session-helper-race" },
  );
  const request = broker.state.listRequests()[0];
  const lease = await broker.grantExactLease({
    requestId: request.requestId,
    actor: "approver:user123",
  });

  let executions = 0;
  const runAttempt = () =>
    executeApprovedLease(
      { leaseId: lease.leaseId, helperConfigPath },
      {
        uid: 0,
        async runCommand() {
          executions += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return 0;
        },
      },
    );

  const results = await Promise.allSettled([runAttempt(), runAttempt()]);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");

  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(executions, 1);
  assert.match(rejected[0]?.reason?.message || "", /lease is not active/i);

  const updatedLease = await broker.state.getLeaseByIdFresh(lease.leaseId);
  assert.equal(updatedLease?.state, "used");
  broker.dispose();
});

test("after_tool_call is audit-only for approved helper-backed runs", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-audit-request",
    },
    { sessionKey: "session-audit" },
  );
  const request = broker.state.listRequests()[0];
  const lease = await broker.grantExactLease({
    requestId: request.requestId,
    actor: "approver:user123",
  });

  const allowResult = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-audit-observed",
    },
    { sessionKey: "session-audit" },
  );
  assert.match(allowResult?.params?.cmd || "", /\bexec --lease-id\b/);

  await broker.onAfterToolCall({
    toolCallId: "call-audit-observed",
    toolName: "exec_command",
    params: allowResult?.params || {},
    result: { code: 0 },
  });

  const updatedLease = broker.state.getLeaseById(lease.leaseId);
  assert.equal(updatedLease?.state, "active");

  const auditEvents = await readAuditEvents(stateDir);
  assert.equal(auditEvents.at(-1)?.eventType, "approved_tool_result_observed");
  broker.dispose();
});

test("applyApprovalIntent with no denies the pending request and surfaces context", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }));
  await broker.stateReady;

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-deny-request",
    },
    { sessionKey: "session-deny" },
  );
  const request = broker.state.listRequests()[0];

  await broker.applyApprovalIntent({
    requestId: request.requestId,
    intent: "no",
    actor: "approver:user456",
  });

  const updatedRequest = broker.state.getRequestById(request.requestId);
  assert.equal(updatedRequest?.state, "denied");

  const promptResult = await broker.onBeforePromptBuild({}, { sessionKey: "session-deny" });
  assert.match(promptResult?.prependContext || "", /approval denial/i);
  assert.match(promptResult?.prependContext || "", /Denied command: sudo systemctl restart openclaw-gateway\.service/i);
  broker.dispose();
});

test("before_prompt_build can auto-grant from a trusted user reply in live messages", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }), {
    reviewApprovalIntent({ replyText }) {
      return replyText === "yes" ? "yes" : "unclear";
    },
  });
  await broker.stateReady;

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-live-message-request",
    },
    { sessionKey: "session-live", agentId: "main" },
  );

  const promptResult = await broker.onBeforePromptBuild(
    {
      messages: [
        {
          role: "assistant",
          content:
            "[openclaw-lease-broker] approval required before running sudo command. Retry only after approval.",
        },
        { role: "user", content: "yes" },
      ],
    },
    { sessionKey: "session-live", agentId: "main" },
  );

  assert.match(promptResult?.prependContext || "", /recorded approval/i);

  const allowResult = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-live-message-retry",
    },
    { sessionKey: "session-live", agentId: "main" },
  );
  assert.match(allowResult?.params?.cmd || "", /\bexec --lease-id\b/);
  broker.dispose();
});

test("before_agent_start prefers the current prompt reply over stale cached user text", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }), {
    reviewApprovalIntent({ replyText }) {
      return replyText === "yes" ? "yes" : "unclear";
    },
  });
  await broker.stateReady;

  await broker.onBeforeToolCall(
    {
      toolName: "exec",
      params: { command: "sudo -n true" },
      toolCallId: "call-legacy-stale-request",
    },
    { sessionKey: "session-legacy-stale", agentId: "main" },
  );

  await broker.onBeforeMessageWrite(
    {
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "[openclaw-lease-broker] approval required before running sudo command. Retry only after approval.",
          },
        ],
      },
    },
    { sessionKey: "session-legacy-stale", agentId: "main" },
  );

  await broker.onBeforeMessageWrite(
    {
      message: {
        role: "user",
        content: [{ type: "text", text: "Run sudo -n true exactly once. Do not explain first." }],
      },
    },
    { sessionKey: "session-legacy-stale", agentId: "main" },
  );

  const promptResult = await broker.onBeforeAgentStart(
    {
      prompt: "yes",
      messages: [],
    },
    { sessionKey: "session-legacy-stale", agentId: "main" },
  );

  assert.match(promptResult?.prependContext || "", /recorded approval/i);
  const request = broker.state.listRequests()[0];
  assert.equal(request?.state, "approved");
  broker.dispose();
});

test("before_tool_call can auto-grant from persisted session transcript on retry", async () => {
  const stateDir = await createTempStateDir();
  const broker = createLeaseBroker(createFakeApi({ stateDir }), {
    reviewApprovalIntent({ replyText }) {
      return replyText === "yes" ? "yes" : "unclear";
    },
  });
  await broker.stateReady;

  await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-transcript-request",
    },
    { sessionKey: "session-transcript", agentId: "main" },
  );

  await seedPersistedSessionTranscript({
    stateDir,
    agentId: "main",
    sessionKey: "session-transcript",
    assistantText:
      "[openclaw-lease-broker] approval required before running sudo command. Retry only after approval.",
    userText: "yes",
  });

  const allowResult = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      toolCallId: "call-transcript-retry",
    },
    { sessionKey: "session-transcript", agentId: "main" },
  );

  assert.match(allowResult?.params?.cmd || "", /\bexec --lease-id\b/);
  broker.dispose();
});
