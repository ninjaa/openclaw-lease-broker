# OpenClaw Lease Broker

OpenClaw-native privileged execution broker for occasional human-approved admin actions.

The target product shape is:

- OpenClaw plugin client running unprivileged as the runtime user
- root-owned local broker daemon as the only approval and execution authority
- local admin CLI for manual approve / deny / revoke
- `reviewd` as the standard operator-facing explainer / review process
- Mattermost-backed out-of-band review as the default MVP transport
- Twilio WhatsApp / SMS as the next transport family, not implemented in MVP

The source of truth is [SPEC.md](./SPEC.md).

## Mental Model

```text
Agent asks to run: sudo systemctl restart openclaw-gateway.service
        |
        v
plugin detects explicit sudo and submits exact request to broker
        |
        v
no exact approval yet -> block and record pending request
        |
        v
human approves outside OpenClaw
        |
        v
broker grants one exact single-use lease
        |
        v
agent retries the exact sudo command
        |
        v
plugin asks broker to execute approved lease
        |
        v
broker validates, consumes, and runs the stored exact command as root
        |
        v
stdout/stderr/exit code flow back through normal OpenClaw tool execution
```

## Install Shape

This is not a plugin-only security feature.

There are two install steps:

1. Install the unprivileged OpenClaw plugin package.
2. Run a one-time host bootstrap as `root`, for example `openclaw-lease-broker-install-host`, to install the broker daemon, `reviewd`, CLI, sockets, and root-owned state.

If only the plugin is installed, protected requests must fail closed with a clear “broker unavailable; host bootstrap required” message.

In the shipped MVP, that host bootstrap also installs `reviewd` with its own Mattermost bot token and config. The OpenClaw runtime never gets the `reviewd` transport secret.

## Operator UX

Nontechnical operators should not be asked to approve raw shell blindly.

`reviewd` is responsible for presenting:

- the exact command
- a plain-English summary of what it does
- expected effect
- likely risk
- a “safe vs surprising” note

That explanation should usually come from model-assisted review. If model inference is unavailable, `reviewd` must fall back to a deterministic summary so the operator is never left with only raw shell text.

## Trust Model

The design goal is:

- `openclaw` may request
- `openclaw` may not approve
- `openclaw` may not mint privileged authority
- only the broker executes as root

If `reviewd` uses model inference, it should get its own secret projection from the same source of truth as OpenClaw. The broker itself should not have provider keys.

## Scope

Public core:

- plugin client
- broker daemon
- reviewd
- broker CLI
- exact single-use approvals
- Mattermost DM review
- manual approve / deny / revoke fallback

Next layer:

- richer model-assisted explanation and routing
- Twilio WhatsApp / SMS transport

See [SPEC.md](./SPEC.md) for the full contract and rollout plan.
