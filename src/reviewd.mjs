import { spawn } from "node:child_process";
import { BrokerClient } from "./broker-client.mjs";
import { classifyApprovalIntent } from "./approval-intent.mjs";
import { ReviewdStateStore } from "./reviewd-state.mjs";
import {
  createMattermostClient,
  createMattermostDirectChannel,
  createMattermostPost,
  fetchMattermostMe,
  fetchMattermostUserByUsername,
  listMattermostChannelPosts,
} from "./mattermost-client.mjs";

function summarizeSystemctl(tokens) {
  const action = tokens[1] || "run";
  const service = tokens[2] || "service";
  return {
    summary: `Run systemctl ${action} on ${service}.`,
    expectedEffect: `This will ask systemd to ${action} ${service}.`,
    riskNote: "Service availability may change immediately.",
    surpriseNote: "",
  };
}

function summarizeUserAdd(tokens) {
  const username = tokens.at(-1) || "new user";
  return {
    summary: `Create the Unix user ${username}.`,
    expectedEffect: `A new local account named ${username} will be created.`,
    riskNote: "This changes local account access on the host.",
    surpriseNote: "Creating users is security-sensitive and should be intentional.",
  };
}

export function buildDeterministicExplanation(request = {}) {
  const targetCommand = String(request.targetCommand || "").trim();
  if (!targetCommand) {
    return {
      summary: "Run one privileged shell command.",
      expectedEffect: "This will execute one exact command as root.",
      riskNote: "Privileged commands can change the host immediately.",
      surpriseNote: "",
    };
  }

  const tokens = targetCommand.split(/\s+/);
  if (tokens[0] === "systemctl" && tokens.length >= 3) {
    return summarizeSystemctl(tokens);
  }
  if ((tokens[0] === "useradd" || tokens[0] === "adduser") && tokens.length >= 2) {
    return summarizeUserAdd(tokens);
  }

  return {
    summary: `Run privileged command: ${targetCommand}`,
    expectedEffect: "This will execute the exact approved command as root.",
    riskNote: "The command runs with full root privileges.",
    surpriseNote: "",
  };
}

export async function runNotifyCommand(command, payload) {
  const argv = Array.isArray(command) ? command.map((part) => String(part || "")).filter(Boolean) : [];
  if (argv.length === 0) {
    return 0;
  }
  return await new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      stdio: ["pipe", "inherit", "inherit"],
      env: process.env,
    });
    child.on("error", reject);
    child.stdin.end(`${JSON.stringify(payload, null, 2)}\n`);
    child.on("close", (code) => resolve(typeof code === "number" ? code : 1));
  });
}

function buildMattermostReviewMessage(request, transport = {}) {
  const lines = [
    transport.hostLabel
      ? `OpenClaw requested one privileged action on ${transport.hostLabel}.`
      : "OpenClaw requested one privileged action.",
    request.summary ? `Summary: ${request.summary}` : "",
    request.expectedEffect ? `Expected effect: ${request.expectedEffect}` : "",
    request.riskNote ? `Risk: ${request.riskNote}` : "",
    request.surpriseNote ? `Attention: ${request.surpriseNote}` : "",
    request.sudoCommand ? `Exact command: ${request.sudoCommand}` : "",
    "Reply yes, no, or unclear in this DM.",
  ];
  return lines.filter(Boolean).join("\n");
}

function buildMattermostDecisionMessage(intent) {
  if (intent === "yes") {
    return "Approved. OpenClaw may retry the exact privileged command once.";
  }
  if (intent === "no") {
    return "Denied. OpenClaw will keep the privileged command blocked.";
  }
  return "I could not classify that as yes or no. Please reply yes or no.";
}

async function resolveMattermostApprover(client, transport) {
  if (transport.approverUserId) {
    return {
      userId: transport.approverUserId,
      label: `user:${transport.approverUserId}`,
    };
  }
  if (transport.approverUsername) {
    const user = await fetchMattermostUserByUsername(client, transport.approverUsername);
    const userId = String(user?.id || "").trim();
    if (!userId) {
      throw new Error(`unknown Mattermost approver username: ${transport.approverUsername}`);
    }
    return {
      userId,
      label: `@${transport.approverUsername}`,
    };
  }
  throw new Error("Mattermost transport requires approverUserId or approverUsername");
}

async function ensureMattermostNotification({ client, request, transport, reviewState, botUserId }) {
  const current = reviewState.getRequest(request.requestId);
  if (current?.mattermost?.channelId && current?.mattermost?.postId) {
    return current;
  }

  const approver = await resolveMattermostApprover(client, transport);
  const dm = await createMattermostDirectChannel(client, [botUserId, approver.userId]);
  const post = await createMattermostPost(client, {
    channelId: dm.id,
    message: buildMattermostReviewMessage(request, transport),
  });

  return await reviewState.setRequest(request.requestId, {
    ...current,
    mattermost: {
      approverUserId: approver.userId,
      approverLabel: approver.label,
      channelId: String(dm?.id || "").trim(),
      postId: String(post?.id || "").trim(),
      notifiedAt: Number(post?.create_at || Date.now()),
      lastSeenPostId: String(post?.id || "").trim(),
      lastSeenCreateAt: Number(post?.create_at || Date.now()),
      lastIntent: "",
      decisionPostId: "",
    },
  });
}

async function processMattermostDecision({
  client,
  request,
  stateEntry,
  reviewState,
  reviewSocketPath,
  intent,
  post,
}) {
  const reviewer = new BrokerClient({ socketPath: reviewSocketPath });
  const actor = `reviewd:mattermost:${stateEntry.mattermost.approverUserId || "unknown"}`;

  if (intent === "yes") {
    await reviewer.request("approve_request", {
      requestId: request.requestId,
      actor,
    });
  } else if (intent === "no") {
    await reviewer.request("deny_request", {
      requestId: request.requestId,
      actor,
    });
  }

  await createMattermostPost(client, {
    channelId: stateEntry.mattermost.channelId,
    message: buildMattermostDecisionMessage(intent),
  });

  await reviewState.setRequest(request.requestId, {
    ...stateEntry,
    mattermost: {
      ...stateEntry.mattermost,
      lastSeenPostId: String(post?.id || stateEntry.mattermost.lastSeenPostId || "").trim(),
      lastSeenCreateAt: Number(post?.create_at || stateEntry.mattermost.lastSeenCreateAt || Date.now()),
      lastIntent: intent,
      decisionPostId: String(post?.id || "").trim(),
    },
  });
}

function pickMattermostRequestForReply(items, post) {
  const createdAt = Number(post?.create_at || 0);
  if (!createdAt) {
    return null;
  }

  let selected = null;
  for (const item of items) {
    const mattermost = item?.entry?.mattermost || {};
    const notifiedAt = Number(mattermost.notifiedAt || 0);
    const lastSeenCreateAt = Number(mattermost.lastSeenCreateAt || 0);
    if (createdAt <= Math.max(notifiedAt, lastSeenCreateAt)) {
      continue;
    }
    if (!selected) {
      selected = item;
      continue;
    }
    const selectedNotifiedAt = Number(selected?.entry?.mattermost?.notifiedAt || 0);
    if (notifiedAt >= selectedNotifiedAt) {
      selected = item;
    }
  }
  return selected;
}

async function markMattermostReplySeenForOtherRequests({ items, stateStore, post, targetRequestId }) {
  const createdAt = Number(post?.create_at || 0);
  const postId = String(post?.id || "").trim();
  if (!createdAt || !postId) {
    return;
  }

  for (const item of items) {
    if (item?.request?.requestId === targetRequestId) {
      continue;
    }
    const mattermost = item?.entry?.mattermost || {};
    const lastSeenCreateAt = Number(mattermost.lastSeenCreateAt || 0);
    const notifiedAt = Number(mattermost.notifiedAt || 0);
    if (createdAt <= Math.max(lastSeenCreateAt, notifiedAt)) {
      continue;
    }
    item.entry = await stateStore.setRequest(item.request.requestId, {
      ...item.entry,
      mattermost: {
        ...mattermost,
        lastSeenPostId: postId,
        lastSeenCreateAt: createdAt,
      },
    });
  }
}

async function runMattermostReviewCycle({
  pendingRequests,
  reviewSocketPath,
  reviewdStateFile,
  transport,
}) {
  if (transport.kind !== "mattermost") {
    return;
  }
  if (
    !transport.baseUrl ||
    !transport.botToken ||
    (!transport.approverUserId && !transport.approverUsername)
  ) {
    return;
  }

  const stateStore = new ReviewdStateStore({ filePath: reviewdStateFile });
  await stateStore.init();

  const client = createMattermostClient({
    baseUrl: transport.baseUrl,
    botToken: transport.botToken,
  });
  const me = await fetchMattermostMe(client);
  const botUserId = String(me?.id || "").trim();
  if (!botUserId) {
    throw new Error("unable to resolve Mattermost reviewd bot user id");
  }

  const trackedRequests = [];
  for (const request of pendingRequests) {
    const entry = await ensureMattermostNotification({
      client,
      request,
      transport,
      reviewState: stateStore,
      botUserId,
    });
    trackedRequests.push({ request, entry });
  }

  const channelMap = new Map();
  for (const item of trackedRequests) {
    const mattermost = item?.entry?.mattermost || {};
    const channelId = String(mattermost.channelId || "").trim();
    const approverUserId = String(mattermost.approverUserId || "").trim();
    if (!channelId || !approverUserId) {
      continue;
    }
    const channelItems = channelMap.get(channelId) || [];
    channelItems.push(item);
    channelMap.set(channelId, channelItems);
  }

  for (const [channelId, items] of channelMap.entries()) {
    const approverUserId = String(items[0]?.entry?.mattermost?.approverUserId || "").trim();
    if (!approverUserId) {
      continue;
    }

    const posts = await listMattermostChannelPosts(client, channelId, { perPage: 50 });
    const candidates = posts.filter((post) => {
      const postId = String(post?.id || "").trim();
      const createdAt = Number(post?.create_at || 0);
      if (!postId || !createdAt) {
        return false;
      }
      if (String(post?.user_id || "").trim() !== approverUserId) {
        return false;
      }
      if (String(post?.type || "").trim()) {
        return false;
      }
      return true;
    });

    for (const post of candidates) {
      const target = pickMattermostRequestForReply(items, post);
      if (!target) {
        continue;
      }

      const mattermost = target.entry?.mattermost || {};
      const intent = await classifyApprovalIntent({
        replyText: String(post?.message || ""),
      });
      if (intent === "unclear") {
        await createMattermostPost(client, {
          channelId,
          message: buildMattermostDecisionMessage(intent),
        });
        target.entry = await stateStore.setRequest(target.request.requestId, {
          ...target.entry,
          mattermost: {
            ...mattermost,
            lastSeenPostId: String(post?.id || mattermost.lastSeenPostId || "").trim(),
            lastSeenCreateAt: Number(post?.create_at || Date.now()),
            lastIntent: intent,
          },
        });
        await markMattermostReplySeenForOtherRequests({
          items,
          stateStore,
          post,
          targetRequestId: target.request.requestId,
        });
        continue;
      }

      await processMattermostDecision({
        client,
        request: target.request,
        stateEntry: target.entry,
        reviewState: stateStore,
        reviewSocketPath,
        intent,
        post,
      });
      target.entry = stateStore.getRequest(target.request.requestId);
      await markMattermostReplySeenForOtherRequests({
        items,
        stateStore,
        post,
        targetRequestId: target.request.requestId,
      });
    }
  }
}

export async function runReviewCycle({
  reviewSocketPath,
  reviewdStateFile,
  explainRequest = buildDeterministicExplanation,
  notifyCommand = [],
  transport = { kind: "" },
}) {
  const client = new BrokerClient({ socketPath: reviewSocketPath });
  const pendingRequests = await client.request("list_requests", {
    states: ["pending"],
  });

  const annotated = [];
  for (const request of pendingRequests) {
    const hasExplanation =
      String(request.summary || "").trim() ||
      String(request.expectedEffect || "").trim() ||
      String(request.riskNote || "").trim() ||
      String(request.surpriseNote || "").trim();
    if (!hasExplanation) {
      const explanation = await explainRequest(request);
      const updated = await client.request("annotate_request", {
        requestId: request.requestId,
        ...explanation,
        actor: "reviewd:annotate",
      });
      annotated.push(updated);
      await runNotifyCommand(notifyCommand, updated);
      continue;
    }
    annotated.push(request);
  }

  if (transport?.kind === "mattermost" && annotated.length > 0) {
    await runMattermostReviewCycle({
      pendingRequests: annotated,
      reviewSocketPath,
      reviewdStateFile,
      transport,
    });
  }

  return annotated;
}
