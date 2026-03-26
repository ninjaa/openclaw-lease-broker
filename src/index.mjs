import { PLUGIN_ID, normalizeConfig } from "./config.mjs";
import { detectBrokeredCommand } from "./command.mjs";
import { BrokerClient } from "./broker-client.mjs";
import { buildBrokerctlExecCommand } from "./brokerctl-command.mjs";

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

function buildUnsupportedSudoBlockReason(command, error) {
  return (
    `[${PLUGIN_ID}] this sudo form is not supported by the lease broker. ` +
    `Command: ${command.rawCommand}. ` +
    `Reason: ${error instanceof Error ? error.message : String(error)}.`
  );
}

function buildPendingBlockReason(command) {
  return (
    `[${PLUGIN_ID}] approval required before running sudo command. ` +
    `Command: ${command.sudoCommand}. ` +
    `A human operator must review this exact command outside OpenClaw first.`
  );
}

function buildDeniedBlockReason(command) {
  return (
    `[${PLUGIN_ID}] the latest operator decision denied this exact sudo command. ` +
    `Command: ${command.sudoCommand}. ` +
    `Do not retry unless a later explicit approval is recorded.`
  );
}

function buildBrokerUnavailableReason(error) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    `[${PLUGIN_ID}] broker unavailable. ` +
    `Protected sudo requests fail closed until host bootstrap installs and starts the broker. ` +
    `Reason: ${message}.`
  );
}

function buildStatusToken(status) {
  const request = status?.request || {};
  return [
    String(status?.status || ""),
    String(request.requestId || ""),
    Number(request.updatedAt || 0),
    String(request.summary || ""),
    String(request.expectedEffect || ""),
    String(request.riskNote || ""),
    String(request.surpriseNote || ""),
  ].join(":");
}

function buildStatusNote(status) {
  const request = status?.request || {};
  const command = String(request.sudoCommand || request.rawCommand || "").trim();
  const summary = String(request.summary || "").trim();
  const effect = String(request.expectedEffect || "").trim();
  const risk = String(request.riskNote || "").trim();
  const surprise = String(request.surpriseNote || "").trim();

  if (status?.status === "pending") {
    return [
      `[${PLUGIN_ID}] operator review is pending for one privileged command.`,
      command ? `Command: ${command}` : "",
      summary ? `Summary: ${summary}` : "",
      effect ? `Expected effect: ${effect}` : "",
      risk ? `Risk: ${risk}` : "",
      surprise ? `Attention: ${surprise}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (status?.status === "approved") {
    return [
      `[${PLUGIN_ID}] one exact privileged command was approved.`,
      command ? `Approved command: ${command}` : "",
      summary ? `Summary: ${summary}` : "",
      `Retry only the exact approved command once.`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (status?.status === "denied") {
    return [
      `[${PLUGIN_ID}] one privileged command was denied by operator review.`,
      command ? `Denied command: ${command}` : "",
      summary ? `Summary: ${summary}` : "",
      `Do not retry unless a later explicit approval is recorded.`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (status?.status === "broker_unavailable") {
    return String(status?.message || "").trim();
  }

  return "";
}

export function createLeaseBroker(api) {
  const logger = resolveLogger(api?.logger);
  const config = normalizeConfig(api?.pluginConfig);
  const requester = new BrokerClient({ socketPath: config.brokerSocketPath });
  const surfacedSessionStatus = new Map();
  const executedToolCalls = new Map();

  async function getSessionStatus(sessionKey) {
    const normalizedSessionKey = String(sessionKey || "").trim();
    if (!normalizedSessionKey) {
      return { status: "none" };
    }
    try {
      return await requester.request("get_session_status", {
        sessionKey: normalizedSessionKey,
      });
    } catch (error) {
      return {
        status: "broker_unavailable",
        message: buildBrokerUnavailableReason(error),
      };
    }
  }

  async function onBeforeToolCall(event, ctx = {}) {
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

    const sessionKey = String(ctx?.sessionKey || "").trim();
    if (!sessionKey) {
      return {
        block: true,
        blockReason: `[${PLUGIN_ID}] missing session key for privileged request.`,
      };
    }

    let result;
    try {
      result = await requester.request("submit_request", {
        sessionKey,
        toolName: command.toolName,
        rawCommand: command.rawCommand,
        sudoCommand: command.sudoCommand,
        targetCommand: command.targetCommand,
        targetHash: command.targetHash,
        reason: command.reason,
        riskLevel: command.riskLevel,
      });
    } catch (error) {
      return {
        block: true,
        blockReason: buildBrokerUnavailableReason(error),
      };
    }

    if (result?.status === "approved") {
      const brokerctlCommand = await buildBrokerctlExecCommand({
        brokerctlPath: config.brokerctlPath,
        brokerSocketPath: config.brokerSocketPath,
        leaseId: result.leaseId,
        sessionKey,
      });
      if (event?.toolCallId) {
        executedToolCalls.set(event.toolCallId, {
          leaseId: result.leaseId,
          sessionKey,
        });
      }
      return {
        params: {
          ...(event?.params || {}),
          [command.commandField]: brokerctlCommand,
        },
      };
    }

    if (result?.status === "denied") {
      return {
        block: true,
        blockReason: buildDeniedBlockReason(command),
      };
    }

    return {
      block: true,
      blockReason: buildPendingBlockReason(command),
    };
  }

  async function onAfterToolCall(event, ctx = {}) {
    if (!event?.toolCallId) {
      return;
    }
    if (!executedToolCalls.has(event.toolCallId)) {
      return;
    }
    executedToolCalls.delete(event.toolCallId);
    logger.info(
      `[${LOG_PREFIX}] observed broker-backed tool result session=${String(ctx?.sessionKey || "")}`,
    );
  }

  async function runPromptPhase(_event, ctx = {}) {
    const sessionKey = String(ctx?.sessionKey || "").trim();
    if (!sessionKey) {
      return undefined;
    }

    const status = await getSessionStatus(sessionKey);
    const token = buildStatusToken(status);
    if (!token || surfacedSessionStatus.get(sessionKey) === token) {
      return undefined;
    }
    surfacedSessionStatus.set(sessionKey, token);

    const prependContext = buildStatusNote(status);
    return prependContext ? { prependContext } : undefined;
  }

  async function onBeforePromptBuild(event, ctx = {}) {
    return await runPromptPhase(event, ctx);
  }

  async function onBeforeAgentStart(event, ctx = {}) {
    return await runPromptPhase(event, ctx);
  }

  function dispose() {}

  if (typeof api?.on === "function") {
    api.on("before_tool_call", onBeforeToolCall);
    api.on("after_tool_call", onAfterToolCall);
    api.on("before_prompt_build", onBeforePromptBuild);
    api.on("before_agent_start", onBeforeAgentStart);
  }

  return {
    config,
    requester,
    stateReady: Promise.resolve(),
    onBeforeToolCall,
    onAfterToolCall,
    onBeforePromptBuild,
    onBeforeAgentStart,
    getSessionStatus,
    dispose,
  };
}

const plugin = {
  id: PLUGIN_ID,
  name: "OpenClaw Lease Broker",
  description: "Broker-backed approval loop for explicit privileged command retries.",
  register(api) {
    const broker = createLeaseBroker(api);
    api?.logger?.info?.(`[${LOG_PREFIX}] register() initialized`);
    return broker;
  },
};

export default plugin;
