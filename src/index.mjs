import { createHash } from "node:crypto";
import { classifyApprovalIntent } from "./approval-intent.mjs";
import { PLUGIN_ID, normalizeConfig } from "./config.mjs";
import { detectBrokeredCommand } from "./command.mjs";
import { buildHelperInvocation } from "./helper.mjs";
import {
  extractLatestMessageText,
  extractMessageText,
  extractPreviousAssistantText,
  hasExplicitRefusalIntent,
  isApprovalResponseContext,
  loadLatestSessionApprovalMessages,
  normalizeApprovalIntentText,
} from "./session-transcript.mjs";
import { JsonLeaseBrokerState } from "./state.mjs";

const LOG_PREFIX = PLUGIN_ID;

function noop() {}

function resolveLogger(logger = {}) {
  return {
    debug: typeof logger.debug === "function" ? logger.debug.bind(logger) : noop,
    info: typeof logger.info === "function" ? logger.info.bind(logger) : noop,
    warn: typeof logger.warn === "function" ? logger.warn.bind(logger) : noop,
    error: typeof logger.error === "function" ? logger.error.bind(logger) : noop,
  };
}

function hashText(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

function truncateForLog(text, maxChars = 120) {
  const normalized = String(text || "").trim().replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trim()}…`;
}

function buildApprovalBlockReason(command) {
  return (
    `[${PLUGIN_ID}] approval required before running sudo command. ` +
    `Command: ${command.sudoCommand}. ` +
    `A trusted human must approve this exact command before one retry is allowed.`
  );
}

function buildApprovalGrantedNote(commandText) {
  const command = String(commandText || "").trim();
  return (
    `[${PLUGIN_ID}] recorded approval for one pending sudo command. ` +
    `${command ? `Approved command: ${command}. ` : ""}` +
    `Retry only the exact approved command once.`
  );
}

function buildApprovalDeniedNote(commandText) {
  const command = String(commandText || "").trim();
  return (
    `[${PLUGIN_ID}] recorded an approval denial for one pending sudo command. ` +
    `${command ? `Denied command: ${command}. ` : ""}` +
    `Do not retry it unless a later explicit approval is recorded.`
  );
}

function buildDeniedBlockReason(command) {
  return (
    `[${PLUGIN_ID}] latest trusted human reply denied this exact sudo command. ` +
    `Command: ${command.sudoCommand}. ` +
    `Do not retry unless it is explicitly approved later.`
  );
}

function buildUnsupportedSudoBlockReason(command, error) {
  return (
    `[${PLUGIN_ID}] this sudo form is not supported by the bundled helper. ` +
    `Command: ${command.rawCommand}. ` +
    `Reason: ${error instanceof Error ? error.message : String(error)}.`
  );
}

export function createLeaseBroker(api, options = {}) {
  const logger = resolveLogger(api?.logger);
  const runtimeStateDir =
    options.stateDir ||
    (typeof api?.runtime?.state?.resolveStateDir === "function"
      ? api.runtime.state.resolveStateDir()
      : undefined);
  const config = normalizeConfig(api?.pluginConfig, runtimeStateDir);
  const state = new JsonLeaseBrokerState({
    dir: config.storeDir,
    auditFileName: config.auditFile,
    logger,
    now: options.now || (() => Date.now()),
  });
  const stateReady = state.init();
  const pendingToolCallLeaseIds = new Map();
  const recentSessionMessages = new Map();
  const reviewApprovalIntent = options.reviewApprovalIntent;

  function logApprovalIntentEvent(event, payload = {}) {
    logger.info(`[${LOG_PREFIX}] ${JSON.stringify({ event, ...payload })}`);
  }

  function logApprovalIntentSkip(sessionKey, source, reason, payload = {}) {
    logApprovalIntentEvent("approval_intent_skip", {
      sessionKey,
      source,
      reason,
      ...payload,
    });
  }

  function rememberRecentSessionMessage(sessionKey, role, text) {
    const normalizedSessionKey = String(sessionKey || "").trim();
    const normalizedRole = String(role || "").trim();
    const normalizedText = String(text || "").trim();
    if (!normalizedSessionKey || !normalizedRole || !normalizedText) {
      return;
    }
    const next = recentSessionMessages.get(normalizedSessionKey) || {};
    if (normalizedRole === "user") {
      next.latestUserText = normalizedText;
    } else if (normalizedRole === "assistant") {
      next.latestAssistantText = normalizedText;
    } else {
      return;
    }
    next.updatedAt = Date.now();
    recentSessionMessages.set(normalizedSessionKey, next);
  }

  async function resolveApprovalIntentForSession({
    sessionKey,
    latestUserText,
    previousAssistantText,
    source,
  }) {
    const normalizedSessionKey = String(sessionKey || "").trim();
    if (!normalizedSessionKey) {
      return;
    }

    const latestUserIntentText = normalizeApprovalIntentText(latestUserText) || latestUserText || "";
    if (!latestUserIntentText) {
      logApprovalIntentSkip(normalizedSessionKey, source, "missing_latest_user_text");
      return;
    }

    const requests = await state.listSessionRequestsFresh(normalizedSessionKey, ["pending", "denied"]);
    if (requests.length !== 1) {
      logApprovalIntentSkip(normalizedSessionKey, source, "request_count_mismatch", {
        requestCount: requests.length,
      });
      return;
    }

    if (!isApprovalResponseContext(latestUserIntentText, previousAssistantText)) {
      logApprovalIntentSkip(normalizedSessionKey, source, "not_approval_response_context", {
        latestUserPreview: truncateForLog(latestUserIntentText),
        previousAssistantPreview: truncateForLog(previousAssistantText),
      });
      return;
    }

    const request = requests[0];
    const latestIntentHash = hashText(latestUserIntentText);
    if (request.lastIntentMessageHash === latestIntentHash) {
      logApprovalIntentSkip(normalizedSessionKey, source, "duplicate_intent_message", {
        requestId: request.requestId,
      });
      return;
    }
    await state.recordRequestIntentHash(request.requestId, latestIntentHash);

    if (hasExplicitRefusalIntent(latestUserIntentText)) {
      await state.denyRequest(request.requestId, `approval-intent:${source}`);
      state.noteSession(request.sessionKey, buildApprovalDeniedNote(request.sudoCommand));
      logApprovalIntentEvent("approval_intent_denied", {
        sessionKey: normalizedSessionKey,
        source,
        requestId: request.requestId,
        decision: "no",
      });
      return;
    }

    const intent = await classifyApprovalIntent({
      replyText: latestUserIntentText,
      previousAssistantText,
      request,
      requests,
      classifier: reviewApprovalIntent,
    });

    if (intent === "yes") {
      await grantExactLease({
        requestId: request.requestId,
        actor: `approval-intent:${source}`,
      });
      logApprovalIntentEvent("approval_intent_granted", {
        sessionKey: normalizedSessionKey,
        source,
        requestId: request.requestId,
        decision: "yes",
      });
      return;
    }

    if (intent === "no") {
      await state.denyRequest(request.requestId, `approval-intent:${source}`);
      state.noteSession(request.sessionKey, buildApprovalDeniedNote(request.sudoCommand));
      logApprovalIntentEvent("approval_intent_denied", {
        sessionKey: normalizedSessionKey,
        source,
        requestId: request.requestId,
        decision: "no",
      });
      return;
    }

    logApprovalIntentSkip(normalizedSessionKey, source, "approval_intent_unclear", {
      requestId: request.requestId,
    });
  }

  async function reconcileApprovalIntent(event, ctx = {}, source) {
    if (!runtimeStateDir) {
      return;
    }
    const sessionKey = ctx.sessionKey || "";
    if (!sessionKey) {
      return;
    }
    const persistedMessages = await loadLatestSessionApprovalMessages(
      runtimeStateDir,
      ctx.agentId,
      sessionKey,
    );
    const recentMessages = recentSessionMessages.get(sessionKey);
    const fallbackLatestUser = extractLatestMessageText(event?.messages || [], "user", 2000);
    const promptLatestUserText = normalizeApprovalIntentText(event?.prompt) || event?.prompt || "";
    const latestUserText =
      fallbackLatestUser?.text ||
      promptLatestUserText ||
      recentMessages?.latestUserText ||
      persistedMessages?.latestUserText ||
      "";
    const previousAssistantText =
      extractPreviousAssistantText(event?.messages || [], fallbackLatestUser?.index ?? -1, 2000) ||
      recentMessages?.latestAssistantText ||
      persistedMessages?.previousAssistantText ||
      "";
    await resolveApprovalIntentForSession({
      sessionKey,
      latestUserText,
      previousAssistantText,
      source,
    });
  }

  async function onBeforeToolCall(event, ctx = {}) {
    await stateReady;
    let command;
    try {
      command = detectBrokeredCommand(event, config);
    } catch (error) {
      const rawCommand = String(event?.params?.cmd || event?.params?.command || "").trim();
      return {
        block: true,
        blockReason: buildUnsupportedSudoBlockReason({ rawCommand }, error),
      };
    }
    if (!command) {
      return undefined;
    }

    await reconcileApprovalIntent(event, ctx, "before_tool_call");

    const matchingLease = await state.findMatchingActiveLease({
      sessionKey: ctx.sessionKey || "",
      toolName: event.toolName,
      targetHash: command.targetHash,
    });
    if (matchingLease) {
      if (event?.toolCallId) {
        pendingToolCallLeaseIds.set(event.toolCallId, matchingLease.leaseId);
      }
      if (config.helperPath && config.helperInvoker && command.commandField) {
        const helperCommand = buildHelperInvocation({
          helperInvoker: config.helperInvoker,
          helperPath: config.helperPath,
          leaseId: matchingLease.leaseId,
        });
        return {
          params: {
            ...(event?.params || {}),
            [command.commandField]: helperCommand,
          },
        };
      }
      return undefined;
    }

    const deniedRequest = await state.findSessionRequestFresh(
      ctx.sessionKey || "",
      event.toolName,
      command.targetHash,
      ["denied"],
    );
    if (deniedRequest) {
      return {
        block: true,
        blockReason: buildDeniedBlockReason(command),
      };
    }

    const request = await state.upsertPendingRequest({
      sessionKey: ctx.sessionKey || "",
      toolName: event.toolName,
      rawCommand: command.rawCommand,
      sudoCommand: command.sudoCommand,
      targetCommand: command.targetCommand,
      targetHash: command.targetHash,
      reason: command.reason,
      riskLevel: command.riskLevel,
    });
    logger.info(
      `[${LOG_PREFIX}] blocked sudo request ${request.requestId} for session=${request.sessionKey}`,
    );
    return {
      block: true,
      blockReason: buildApprovalBlockReason(command),
    };
  }

  async function onAfterToolCall(event) {
    await stateReady;
    const leaseId = pendingToolCallLeaseIds.get(event?.toolCallId);
    if (!leaseId) {
      return;
    }
    pendingToolCallLeaseIds.delete(event.toolCallId);
    await state.recordAudit("approved_tool_result_observed", {
      leaseId,
      actor: `plugin:${PLUGIN_ID}`,
      details: {
        toolName: String(event?.toolName || "").trim(),
        success: !event?.error,
        error: event?.error || "",
      },
    });
  }

  async function runApprovalPromptPhase(event, ctx = {}, source) {
    await stateReady;
    await reconcileApprovalIntent(event, ctx, source);
    const prependContext = state.consumeSessionNote(ctx.sessionKey || "");
    if (!prependContext) {
      return undefined;
    }
    return { prependContext };
  }

  async function onBeforePromptBuild(event, ctx = {}) {
    return await runApprovalPromptPhase(event, ctx, "before_prompt_build");
  }

  async function onBeforeAgentStart(event, ctx = {}) {
    return await runApprovalPromptPhase(event, ctx, "before_agent_start");
  }

  function onBeforeMessageWrite(event, ctx = {}) {
    const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "").trim();
    if (!sessionKey) {
      return undefined;
    }
    const message = event?.message;
    const role = String(message?.role || "").trim().toLowerCase();
    if (!role) {
      return undefined;
    }
    const text = extractMessageText(message, 2000);
    if (!text) {
      return undefined;
    }
    rememberRecentSessionMessage(sessionKey, role, text);
    return undefined;
  }

  async function grantExactLease({ requestId, actor = "approver:unknown", ttlSec = config.approvalTtlSec }) {
    await stateReady;
    const { request, lease } = await state.grantLease({
      requestId,
      ttlSec: Math.max(1, Number(ttlSec) || config.approvalTtlSec),
      actor,
    });
    state.noteSession(request.sessionKey, buildApprovalGrantedNote(request.sudoCommand));
    return lease;
  }

  async function applyApprovalIntent({ requestId, intent, actor = "approver:unknown" }) {
    await stateReady;
    const normalizedIntent = String(intent || "").trim().toLowerCase();
    if (normalizedIntent === "yes") {
      return await grantExactLease({ requestId, actor });
    }

    if (normalizedIntent === "no") {
      const request = await state.denyRequest(requestId, actor);
      state.noteSession(request.sessionKey, buildApprovalDeniedNote(request.sudoCommand));
      return request;
    }

    if (normalizedIntent === "unclear") {
      return await state.getRequestByIdFresh(requestId);
    }

    throw new Error(`unsupported approval intent: ${intent}`);
  }

  async function resolveTrustedReply({
    requestId,
    replyText,
    actor = "approver:unknown",
    classifier = reviewApprovalIntent,
  }) {
    await stateReady;
    const intent = await classifyApprovalIntent({
      replyText,
      classifier,
    });
    return applyApprovalIntent({
      requestId,
      intent,
      actor,
    });
  }

  async function revokeLease({ leaseId, actor = "approver:unknown" }) {
    await stateReady;
    const lease = await state.revokeLease(leaseId, actor);
    state.noteSession(
      lease.sessionKey,
      `[${PLUGIN_ID}] recorded explicit revocation for one active sudo lease.`,
    );
    return lease;
  }

  function dispose() {}

  if (typeof api?.on === "function") {
    api.on("before_tool_call", onBeforeToolCall);
    api.on("after_tool_call", onAfterToolCall);
    api.on("before_prompt_build", onBeforePromptBuild);
    api.on("before_agent_start", onBeforeAgentStart);
    api.on("before_message_write", onBeforeMessageWrite);
  }

  return {
    config,
    state,
    stateReady,
    onBeforeToolCall,
    onAfterToolCall,
    onBeforePromptBuild,
    onBeforeAgentStart,
    onBeforeMessageWrite,
    grantExactLease,
    applyApprovalIntent,
    applyApprovalDecision: applyApprovalIntent,
    resolveTrustedReply,
    revokeLease,
    dispose,
  };
}

const plugin = {
  id: PLUGIN_ID,
  name: "OpenClaw Lease Broker",
  description: "Approval loop for explicit privileged command retries.",
  register(api) {
    const broker = createLeaseBroker(api);
    api?.logger?.info?.(`[${LOG_PREFIX}] register() initialized`);
    return broker;
  },
};

export default plugin;
