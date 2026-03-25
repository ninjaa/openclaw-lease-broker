import { spawn } from "node:child_process";
import { BrokerClient } from "./broker-client.mjs";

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

export async function runReviewCycle({
  reviewSocketPath,
  explainRequest = buildDeterministicExplanation,
  notifyCommand = [],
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

  return annotated;
}
