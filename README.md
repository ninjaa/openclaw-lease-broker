# OpenClaw Lease Broker

OpenClaw-native plugin for exact human-approved `sudo` execution through a bundled helper.

The plugin intercepts explicit `sudo` attempts, records one pending exact request, resolves a trusted human reply as `yes | no | unclear`, and on approval rewrites the retry to a bundled helper invocation. The helper validates and consumes the lease, then runs the stored exact target command with inherited stdio so OpenClaw sees the real stdout, stderr, and exit code.

## Mental Model

```text
Agent asks to run: sudo systemctl restart openclaw-gateway.service
        |
        v
before_tool_call detects explicit sudo and exact target command
        |
        v
No active exact lease? Block and store one pending request
        |
        v
A trusted human reply is resolved as yes / no / unclear
        |
        v
yes -> grant one exact single-use lease
no -> deny and keep blocked
unclear -> stay pending
        |
        v
Agent retries the exact sudo command once
        |
        v
before_tool_call rewrites it to:
sudo <helperPath> exec --lease-id <leaseId>
        |
        v
helper validates and atomically consumes the lease
        |
        v
helper runs the stored exact target command as root
        |
        v
stdout/stderr/exit code flow through the normal exec tool
        |
        v
after_tool_call records audit metadata only
```

## Public Contract

- The public repo defines the plugin, the bundled helper, the exact-match approval contract, and the lock-backed JSON state model.
- The public repo does not hard-code Mattermost, pod topology, or deployment secrets.
- Approval transport is in-session first. Optional transports such as Mattermost belong behind the core contract.
- Deployment-specific runbooks and smoke notes still belong in the sibling `openclaw-lease-broker-ops` repo.

## What Ships Here

The public repo now ships:

1. Exact `sudo` interception on `exec` and `exec_command`.
2. Pending request / lease state plus lock-backed JSON audit log.
3. Scanner-style `yes | no | unclear` approval intent resolution.
4. A bundled helper CLI that executes approved commands through normal OpenClaw tool flow.
5. Sample helper config and sample sudoers wiring under [`examples/`](./examples).

What remains separate:

- approval / notification adapters such as Mattermost
- per-environment helper install paths and host-specific config
- ops-only runbooks and smoke procedures

## MVP Trust Model

This MVP assumes the OpenClaw runtime Unix user is trusted. It prevents unapproved privileged execution by the agent and keeps approvals exact and auditable, but it is not a hard local-user containment boundary if the helper validates runtime-owned state.

Plugin and helper mutations are serialized with a local state lock so helper-side single-use consume stays authoritative even though the store is still JSON for MVP.

## Approval Transport

Core approval stays in-session first. Optional transport adapters may submit explicit approval decisions into the broker, but Mattermost is one optional adapter, not the product identity.

## Reflection Summary

An optional LLM-generated reflection may summarize what is being asked, expected effect, and likely risk for a human approver. It is advisory-only. It must not alter the exact command, lease scope, helper validation, or the `yes | no | unclear` contract.

## Helper Wiring

The plugin rewrites approved retries to the bundled helper path from plugin config. The helper itself reads its authoritative config from a fixed helper config file, not from unprivileged CLI payload.

Example helper config:

```json
{
  "storeDir": "/home/openclaw/.openclaw/plugins/openclaw-lease-broker"
}
```

See [helper.config.json](./examples/helper.config.json) and [openclaw-lease-broker.sudoers](./examples/openclaw-lease-broker.sudoers) for install-time examples.

## Minimal Plugin Config

```json
{
  "plugins": {
    "entries": {
      "openclaw-lease-broker": {
        "enabled": true,
        "config": {
          "approvalIntentModel": "openai/gpt-5.4-mini",
          "approvalTtlSec": 900
        }
      }
    }
  }
}
```

`helperPath` defaults to the bundled helper inside the installed plugin package. `helperInvoker` defaults to `sudo`.

See [SPEC.md](./SPEC.md) for the full contract and [minimal.plugin.config.json](./examples/minimal.plugin.config.json) for the same plugin config as a file.
