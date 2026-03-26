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
    requesterUid: process.getuid(),
    requesterGid: process.getgid(),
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

test("reviewd can DM a Mattermost approver and classify yes replies", async () => {
  const runtime = await createTestRuntime();
  const originalFetch = globalThis.fetch;
  const createdPosts = [];
  let pollPhase = 0;
  globalThis.fetch = async (url, init = {}) => {
    const text = typeof init.body === "string" ? init.body : "";
    const pathname = new URL(String(url)).pathname;

    if (pathname.endsWith("/api/v4/users/me")) {
      return Response.json({ id: "reviewd-bot" });
    }
    if (pathname.endsWith("/api/v4/channels/direct")) {
      assert.equal(text, JSON.stringify(["reviewd-bot", "owner-user"]));
      return Response.json({ id: "dm-channel-1" });
    }
    if (pathname.endsWith("/api/v4/posts") && init.method === "POST") {
      const payload = JSON.parse(text);
      const createdAt = 1_000 + createdPosts.length;
      createdPosts.push(payload);
      return Response.json({
        id: `post-${createdPosts.length}`,
        channel_id: payload.channel_id,
        user_id: "reviewd-bot",
        message: payload.message,
        create_at: createdAt,
      });
    }
    if (pathname.endsWith("/api/v4/channels/dm-channel-1/posts")) {
      pollPhase += 1;
      const order = pollPhase === 1 ? ["post-1"] : ["post-1", "owner-reply-1"];
      const posts = {
        "post-1": {
          id: "post-1",
          channel_id: "dm-channel-1",
          user_id: "reviewd-bot",
          message: createdPosts[0]?.message || "",
          create_at: 1_000,
        },
      };
      if (pollPhase > 1) {
        posts["owner-reply-1"] = {
          id: "owner-reply-1",
          channel_id: "dm-channel-1",
          user_id: "owner-user",
          message: "do it",
          create_at: 2_000,
        };
      }
      return Response.json({ order, posts });
    }
    throw new Error(`unexpected fetch ${String(url)} ${String(init.method || "GET")}`);
  };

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
        params: { cmd: "sudo id -u" },
      },
      { sessionKey: "session-mattermost-reviewd" },
    );

    await runReviewCycle({
      reviewSocketPath: runtime.reviewSocketPath,
      reviewdStateFile: path.join(runtime.dir, "reviewd-state.json"),
      transport: {
        kind: "mattermost",
        baseUrl: "https://chat.example.com",
        botToken: "reviewd-token",
        approverUserId: "owner-user",
        hostLabel: "dev-security",
      },
    });

    assert.match(createdPosts[0]?.message || "", /Reply yes, no, or unclear/i);

    await runReviewCycle({
      reviewSocketPath: runtime.reviewSocketPath,
      reviewdStateFile: path.join(runtime.dir, "reviewd-state.json"),
      transport: {
        kind: "mattermost",
        baseUrl: "https://chat.example.com",
        botToken: "reviewd-token",
        approverUserId: "owner-user",
        hostLabel: "dev-security",
      },
    });

    const request = await getSingleRequest(runtime);
    assert.equal(request.state, "approved");
    assert.match(createdPosts.at(-1)?.message || "", /Approved\./);
  } finally {
    globalThis.fetch = originalFetch;
    await runtime.close();
  }
});

test("one Mattermost yes reply only approves the newest pending request in the DM", async () => {
  const runtime = await createTestRuntime();
  const originalFetch = globalThis.fetch;
  const createdPosts = [];
  let pollPhase = 0;
  globalThis.fetch = async (url, init = {}) => {
    const text = typeof init.body === "string" ? init.body : "";
    const pathname = new URL(String(url)).pathname;

    if (pathname.endsWith("/api/v4/users/me")) {
      return Response.json({ id: "reviewd-bot" });
    }
    if (pathname.endsWith("/api/v4/channels/direct")) {
      return Response.json({ id: "dm-channel-1" });
    }
    if (pathname.endsWith("/api/v4/posts") && init.method === "POST") {
      const payload = JSON.parse(text);
      const createdAt = 1_000 + createdPosts.length * 100;
      createdPosts.push(payload);
      return Response.json({
        id: `post-${createdPosts.length}`,
        channel_id: payload.channel_id,
        user_id: "reviewd-bot",
        message: payload.message,
        create_at: createdAt,
      });
    }
    if (pathname.endsWith("/api/v4/channels/dm-channel-1/posts")) {
      pollPhase += 1;
      const order =
        pollPhase === 1
          ? ["post-1", "post-2"]
          : ["post-1", "post-2", "owner-reply-1"];
      const posts = {
        "post-1": {
          id: "post-1",
          channel_id: "dm-channel-1",
          user_id: "reviewd-bot",
          message: createdPosts[0]?.message || "",
          create_at: 1_000,
        },
        "post-2": {
          id: "post-2",
          channel_id: "dm-channel-1",
          user_id: "reviewd-bot",
          message: createdPosts[1]?.message || "",
          create_at: 1_100,
        },
      };
      if (pollPhase > 1) {
        posts["owner-reply-1"] = {
          id: "owner-reply-1",
          channel_id: "dm-channel-1",
          user_id: "owner-user",
          message: "do it",
          create_at: 2_000,
        };
      }
      return Response.json({ order, posts });
    }
    throw new Error(`unexpected fetch ${String(url)} ${String(init.method || "GET")}`);
  };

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
        params: { cmd: "sudo id -u" },
      },
      { sessionKey: "session-mm-one-reply-a" },
    );
    await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo id -u" },
      },
      { sessionKey: "session-mm-one-reply-b" },
    );

    const reviewConfig = {
      reviewSocketPath: runtime.reviewSocketPath,
      reviewdStateFile: path.join(runtime.dir, "reviewd-state.json"),
      transport: {
        kind: "mattermost",
        baseUrl: "https://chat.example.com",
        botToken: "reviewd-token",
        approverUserId: "owner-user",
        hostLabel: "dev-security",
      },
    };

    await runReviewCycle(reviewConfig);
    await runReviewCycle(reviewConfig);
    await runReviewCycle(reviewConfig);

    const requests = await runtime.server.state.listRequestsFresh();
    assert.equal(requests.length, 2);
    const first = requests.find((request) => request.sessionKey === "session-mm-one-reply-a");
    const second = requests.find((request) => request.sessionKey === "session-mm-one-reply-b");
    assert.equal(first?.state, "pending");
    assert.equal(second?.state, "approved");
  } finally {
    globalThis.fetch = originalFetch;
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
    const approval = await runtime.reviewer.request("approve_request", {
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
    assert.match(allowResult?.params?.cmd || "", /--auth-file/);
    assert.doesNotMatch(allowResult?.params?.cmd || "", /--lease-id/);
    assert.doesNotMatch(allowResult?.params?.cmd || "", /--session-key/);
    assert.doesNotMatch(allowResult?.params?.cmd || "", new RegExp(approval.lease.leaseId));
  } finally {
    await runtime.close();
  }
});

test("brokerctl exec auth file hides identifiers from argv and consumes the lease", async () => {
  const runtime = await createTestRuntime();
  try {
    const sessionKey = "session-exec";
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
        params: { cmd: "sudo echo broker-ok" },
      },
      { sessionKey },
    );
    const request = await getSingleRequest(runtime);
    const approval = await runtime.reviewer.request("approve_request", {
      requestId: request.requestId,
      actor: "reviewer:test",
    });

    const allowResult = await broker.onBeforeToolCall(
      {
        toolName: "exec_command",
        params: { cmd: "sudo echo broker-ok" },
      },
      { sessionKey },
    );
    const commandString = String(allowResult?.params?.cmd || "");
    assert.match(commandString, /--auth-file/);
    assert.doesNotMatch(commandString, new RegExp(approval.lease.leaseId));
    assert.doesNotMatch(commandString, new RegExp(sessionKey));

    const authFileMatch = commandString.match(/--auth-file\s+'([^']+)'/);
    assert.ok(authFileMatch?.[1], "expected auth file path in brokerctl command");
    const authFilePath = authFileMatch[1];
    const authPayload = JSON.parse(await fs.readFile(authFilePath, "utf8"));
    assert.equal(authPayload.leaseId, approval.lease.leaseId);
    assert.equal(authPayload.sessionKey, sessionKey);

    const { stdout } = await execFileAsync(process.execPath, [
      brokerctlBinPath,
      "exec",
      "--socket",
      runtime.requestSocketPath,
      "--auth-file",
      authFilePath,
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

test("exec_lease rejects unexpected requester uid", async () => {
  const dir = await createTempDir();
  const requestSocketPath = path.join(dir, "request.sock");
  const reviewSocketPath = path.join(dir, "review.sock");
  const storeDir = path.join(dir, "store");
  const server = new LeaseBrokerServer({
    requestSocketPath,
    reviewSocketPath,
    storeDir,
    approvalTtlSec: 900,
    requesterUid: process.getuid(),
    requesterGid: process.getgid(),
    resolvePeerCredentials: async () => ({
      uid: process.getuid() + 1,
      gid: process.getgid(),
      pid: process.pid,
    }),
  });

  try {
    await server.start();
    const requester = new BrokerClient({ socketPath: requestSocketPath });
    const reviewer = new BrokerClient({ socketPath: reviewSocketPath });
    const sessionKey = "session-peer-check";

    await requester.request("submit_request", {
      sessionKey,
      toolName: "exec_command",
      rawCommand: "sudo echo nope",
      sudoCommand: "sudo echo nope",
      targetCommand: "echo nope",
      targetHash: "sha256:peer-check",
      reason: "",
      riskLevel: "high",
    });
    const request = (await server.state.listRequestsFresh())[0];
    const approval = await reviewer.request("approve_request", {
      requestId: request.requestId,
      actor: "reviewer:test",
    });

    await assert.rejects(
      requester.execLease({
        leaseId: approval.lease.leaseId,
        sessionKey,
      }),
      /unexpected requester uid/i,
    );
  } finally {
    await server.stop().catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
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
      "--requester-uid",
      String(process.getuid()),
      "--requester-gid",
      String(process.getgid()),
    ]);

    const brokerConfig = await fs.readFile(
      path.join(prefix, "etc", "openclaw-lease-broker", "broker.json"),
      "utf8",
    );
    const reviewdConfig = await fs.readFile(
      path.join(prefix, "etc", "openclaw-lease-broker", "reviewd.json"),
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
    assert.match(brokerConfig, /requesterUid/);
    assert.match(brokerConfig, /requesterGid/);
    assert.match(reviewdConfig, /"kind": "mattermost"/);
    assert.match(reviewdConfig, /reviewd-state\.json/);
    assert.match(reviewdUnit, /openclaw-lease-reviewd\.mjs/);
    assert.equal(brokerdBin.isFile(), true);
  } finally {
    await fs.rm(prefix, { recursive: true, force: true });
  }
});
