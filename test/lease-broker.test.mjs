import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import plugin, { createLeaseBroker } from "../src/index.mjs";
import { bundledBrokerctlPath, normalizeConfig } from "../src/config.mjs";
import { LeaseBrokerServer } from "../src/broker-server.mjs";
import { BrokerClient } from "../src/broker-client.mjs";
import { runReviewCycle } from "../src/reviewd.mjs";

const execFileAsync = promisify(execFile);
const brokerctlBinPath = fileURLToPath(
  new URL("../bin/openclaw-lease-brokerctl.mjs", import.meta.url),
);
const installHostBinPath = fileURLToPath(
  new URL("../bin/openclaw-lease-broker-install-host.mjs", import.meta.url),
);

function createFakeApi({ pluginConfig = {} } = {}) {
  const hooks = new Map();
  return {
    pluginConfig,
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

async function createTempDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), "lease-broker-"));
}

async function createTestRuntime() {
  const dir = await createTempDir();
  const requestSocketPath = path.join(dir, "request.sock");
  const reviewSocketPath = path.join(dir, "review.sock");
  const storeDir = path.join(dir, "store");
  const server = new LeaseBrokerServer({
    requestSocketPath,
    reviewSocketPath,
    storeDir,
    approvalTtlSec: 900,
  });
  await server.start();
  const requester = new BrokerClient({ socketPath: requestSocketPath });
  const reviewer = new BrokerClient({ socketPath: reviewSocketPath });
  return {
    dir,
    requestSocketPath,
    reviewSocketPath,
    storeDir,
    server,
    requester,
    reviewer,
    async close() {
      await server.stop();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

async function getSingleRequest(runtime) {
  const requests = await runtime.server.state.listRequestsFresh();
  assert.equal(requests.length, 1);
  return requests[0];
}

test("plugin exports expected shape", () => {
  assert.equal(plugin.id, "openclaw-lease-broker");
  assert.equal(typeof plugin.register, "function");
});

test("normalizeConfig applies broker-backed defaults", () => {
  const config = normalizeConfig({});
  assert.deepEqual(config.interceptTools, ["exec", "exec_command"]);
  assert.deepEqual(config.commandFields, ["cmd", "command"]);
  assert.equal(config.brokerSocketPath, "/run/openclaw-lease-broker/request.sock");
  assert.equal(config.brokerctlPath, bundledBrokerctlPath());
});

test("register wires broker-facing hooks", async () => {
  const api = createFakeApi();
  const broker = plugin.register(api);
  await broker.stateReady;
  assert.ok(api.hooks.get("before_tool_call"));
  assert.ok(api.hooks.get("after_tool_call"));
  assert.ok(api.hooks.get("before_prompt_build"));
  assert.ok(api.hooks.get("before_agent_start"));
  assert.equal(typeof broker.applyApprovalIntent, "undefined");
  broker.dispose();
});

test("before_tool_call ignores non-sudo exec requests", async () => {
  const runtime = await createTestRuntime();
  try {
    const broker = createLeaseBroker(
      createFakeApi({
        pluginConfig: {
          brokerSocketPath: runtime.requestSocketPath,
        },
      }),
    );
    const result = await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "echo hello" },
      },
      { sessionKey: "session-non-sudo" },
    );
    assert.equal(result, undefined);
    assert.equal((await runtime.server.state.listRequestsFresh()).length, 0);
  } finally {
    await runtime.close();
  }
});

test("unsupported sudo option shapes are blocked early", async () => {
  const runtime = await createTestRuntime();
  try {
    const broker = createLeaseBroker(
      createFakeApi({
        pluginConfig: {
          brokerSocketPath: runtime.requestSocketPath,
        },
      }),
    );

    const result = await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo -u root id" },
      },
      { sessionKey: "session-unsupported" },
    );

    assert.equal(result?.block, true);
    assert.match(result?.blockReason || "", /not supported by the lease broker/i);
    assert.equal((await runtime.server.state.listRequestsFresh()).length, 0);
  } finally {
    await runtime.close();
  }
});

test("first sudo attempt blocks and broker stores pending request state", async () => {
  const runtime = await createTestRuntime();
  try {
    const broker = createLeaseBroker(
      createFakeApi({
        pluginConfig: {
          brokerSocketPath: runtime.requestSocketPath,
        },
      }),
    );

    const result = await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: {
          cmd: "sudo systemctl restart openclaw-gateway.service",
          reason: "restart after config change",
        },
      },
      { sessionKey: "session-sudo-block" },
    );

    assert.equal(result?.block, true);
    assert.match(result?.blockReason || "", /approval required/i);

    const request = await getSingleRequest(runtime);
    assert.equal(request.state, "pending");
    assert.equal(request.sudoCommand, "sudo systemctl restart openclaw-gateway.service");
    assert.equal(request.targetCommand, "systemctl restart openclaw-gateway.service");
    assert.equal(request.reason, "restart after config change");
  } finally {
    await runtime.close();
  }
});

test("reviewd annotates pending requests with human-readable explanation", async () => {
  const runtime = await createTestRuntime();
  try {
    const broker = createLeaseBroker(
      createFakeApi({
        pluginConfig: {
          brokerSocketPath: runtime.requestSocketPath,
        },
      }),
    );

    await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo systemctl restart openclaw-gateway.service" },
      },
      { sessionKey: "session-reviewd" },
    );

    const [annotated] = await runReviewCycle({
      reviewSocketPath: runtime.reviewSocketPath,
    });

    assert.match(annotated.summary || "", /systemctl restart/i);
    assert.match(annotated.expectedEffect || "", /systemd/i);

    const prompt = await broker.onBeforePromptBuild({}, { sessionKey: "session-reviewd" });
    assert.match(prompt?.prependContext || "", /Summary:/i);
    assert.match(prompt?.prependContext || "", /operator review is pending/i);
  } finally {
    await runtime.close();
  }
});

test("approved retry is rewritten to brokerctl exec", async () => {
  const runtime = await createTestRuntime();
  try {
    const broker = createLeaseBroker(
      createFakeApi({
        pluginConfig: {
          brokerSocketPath: runtime.requestSocketPath,
        },
      }),
    );

    await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo echo root-ok" },
      },
      { sessionKey: "session-approved" },
    );
    const request = await getSingleRequest(runtime);
    await runtime.reviewer.request("approve_request", {
      requestId: request.requestId,
      actor: "reviewer:test",
    });

    const allowResult = await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo echo root-ok" },
        toolCallId: "call-approved",
      },
      { sessionKey: "session-approved" },
    );

    assert.match(allowResult?.params?.cmd || "", /openclaw-lease-brokerctl\.mjs/);
    assert.match(allowResult?.params?.cmd || "", /\bexec\b/);
    assert.match(allowResult?.params?.cmd || "", /--lease-id/);
    assert.match(allowResult?.params?.cmd || "", /--session-key/);
  } finally {
    await runtime.close();
  }
});

test("brokerctl exec streams command output and consumes the lease", async () => {
  const runtime = await createTestRuntime();
  try {
    const sessionKey = "session-exec";
    await runtime.requester.request("submit_request", {
      sessionKey,
      toolName: "exec_command",
      rawCommand: "sudo echo broker-ok",
      sudoCommand: "sudo echo broker-ok",
      targetCommand: "echo broker-ok",
      targetHash: "sha256:test",
      reason: "",
      riskLevel: "high",
    });
    const request = await getSingleRequest(runtime);
    const approval = await runtime.reviewer.request("approve_request", {
      requestId: request.requestId,
      actor: "reviewer:test",
    });

    const { stdout } = await execFileAsync(process.execPath, [
      brokerctlBinPath,
      "exec",
      "--socket",
      runtime.requestSocketPath,
      "--lease-id",
      approval.lease.leaseId,
      "--session-key",
      sessionKey,
    ]);

    assert.match(stdout, /broker-ok/);
    const lease = await runtime.server.state.getLeaseByIdFresh(approval.lease.leaseId);
    assert.equal(lease?.state, "used");

    const audit = await runtime.reviewer.request("get_audit", { limit: 10 });
    assert.equal(audit.at(-1)?.eventType, "approved_tool_result_observed");
  } finally {
    await runtime.close();
  }
});

test("denied request stays blocked on retry", async () => {
  const runtime = await createTestRuntime();
  try {
    const broker = createLeaseBroker(
      createFakeApi({
        pluginConfig: {
          brokerSocketPath: runtime.requestSocketPath,
        },
      }),
    );

    await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo echo nope" },
      },
      { sessionKey: "session-denied" },
    );
    const request = await getSingleRequest(runtime);
    await runtime.reviewer.request("deny_request", {
      requestId: request.requestId,
      actor: "reviewer:test",
    });

    const retry = await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo echo nope" },
      },
      { sessionKey: "session-denied" },
    );

    assert.equal(retry?.block, true);
    assert.match(retry?.blockReason || "", /denied/i);
  } finally {
    await runtime.close();
  }
});

test("broker unavailable fails closed", async () => {
  const broker = createLeaseBroker(
    createFakeApi({
      pluginConfig: {
        brokerSocketPath: "/tmp/does-not-exist/request.sock",
      },
    }),
  );

  const result = await broker.onBeforeToolCall(
    {
      toolName: "exec_command",
      params: { cmd: "sudo echo hello" },
    },
    { sessionKey: "session-broker-down" },
  );

  assert.equal(result?.block, true);
  assert.match(result?.blockReason || "", /broker unavailable/i);
});

test("host bootstrap installer writes broker assets under a prefix", async () => {
  const prefix = await createTempDir();
  try {
    await execFileAsync(process.execPath, [
      installHostBinPath,
      "--prefix",
      prefix,
    ]);

    const brokerConfig = await fs.readFile(
      path.join(prefix, "etc", "openclaw-lease-broker", "broker.json"),
      "utf8",
    );
    const reviewdUnit = await fs.readFile(
      path.join(prefix, "etc", "systemd", "system", "openclaw-lease-reviewd.service"),
      "utf8",
    );
    const brokerdBin = await fs.stat(
      path.join(
        prefix,
        "usr",
        "libexec",
        "openclaw-lease-broker",
        "bin",
        "openclaw-lease-brokerd.mjs",
      ),
    );

    assert.match(brokerConfig, /requestSocketPath/);
    assert.match(reviewdUnit, /openclaw-lease-reviewd\.mjs/);
    assert.equal(brokerdBin.isFile(), true);
  } finally {
    await fs.rm(prefix, { recursive: true, force: true });
  }
});
