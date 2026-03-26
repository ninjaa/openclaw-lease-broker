# OpenClaw Lease Broker Spec

## Summary

`openclaw-lease-broker` is an OpenClaw plugin plus a small local broker system for occasional human-approved privileged execution.

The target architecture is:

- `openclaw` plugin client: unprivileged requester only
- `openclaw-lease-brokerd`: root-owned local broker, authoritative state, exact privileged execution
- `openclaw-lease-brokerctl`: local admin / operator CLI
- `openclaw-lease-reviewd`: standard operator-facing review process for explanation, classification, and transport integration
- Mattermost-backed out-of-band review as the default shipped transport
- Twilio WhatsApp / SMS as the next transport family, not implemented in MVP

This replaces the earlier helper-backed soft-boundary prototype. The public product is no longer defined as “in-session approval plus a sudo helper.” The security boundary is the root-owned broker.

## Design Goal

Keep the public product scanner-shaped:

1. the agent asks for one explicit privileged action
2. the first attempt is blocked and recorded
3. a human decision outside the OpenClaw runtime approves or denies it
4. one exact retry is allowed only after approval
5. the real privileged command runs and OpenClaw sees its real stdout, stderr, and exit code

The important architectural rule is simple:

- OpenClaw may request
- OpenClaw may not approve
- OpenClaw may not mint authority
- only the broker may execute as root

## Architecture Overview

```mermaid
flowchart TD
    A[Agent issues sudo command] --> B[Plugin detects explicit sudo]
    B --> C[Plugin submits exact request to broker]
    C --> D{Exact approved lease exists?}
    D -- no --> E[Broker records pending request]
    E --> F[Plugin blocks tool call]
    F --> G[Operator reviews request outside OpenClaw]
    G --> H{approve / deny / revoke}
    H -- approve --> I[Broker stores exact single-use lease]
    H -- deny --> J[Broker records denial]
    H -- revoke --> K[Broker revokes active lease]
    I --> L[Agent retries exact sudo command]
    L --> M[Plugin asks broker to execute approved lease]
    M --> N[Broker validates and atomically consumes lease]
    N --> O[Broker executes stored target command as root]
    O --> P[stdout/stderr/exit code stream back through plugin]
```

## Components

### Plugin Client

Runs inside OpenClaw as the runtime Unix user.

Responsibilities:

- detect supported explicit `sudo` requests
- compute the exact request key
- submit requests to the broker
- block first attempts
- ask the broker to execute an already-approved exact retry
- surface broker status back into the session

Non-responsibilities:

- no approval authority
- no authoritative lease state
- no model-based `yes | no | unclear` review
- no privileged execution

### Broker Daemon

`openclaw-lease-brokerd` runs as `root` and is the only authority for:

- authoritative request and lease state
- approval / denial / revoke application
- exact-match lease validation
- single-use consume
- privileged command execution
- audit trail

The broker should stay small, deterministic, offline, and boring:

- no LLM calls
- no Mattermost integration
- no internet dependency
- no operator UX logic

### Admin CLI

`openclaw-lease-brokerctl` is the local control tool.

Responsibilities:

- list pending requests
- inspect request details
- approve / deny / revoke
- inspect audit and status
- optionally bridge stdin/stdout for local execution requests

This is the minimum review path and should work even with no adapter installed.

### Review Adapter

`openclaw-lease-reviewd` is part of the intended product shape.

Responsibilities:

- watch or poll broker for pending requests
- generate a human-usable explanation for each request
- notify a human through a transport owned outside the OpenClaw runtime
- accept explicit decisions
- classify free-text replies as `yes | no | unclear` when the chosen transport needs it
- attach explanation metadata back to the request

This is not just “nice to have” UX. For nontechnical operators, explanation is part of the product.

Critical rule:

- the adapter may send explicit structured decisions to the broker
- the broker never trusts raw OpenClaw session text
- one free-text human reply must resolve at most one pending request

MVP transport shape:

- `reviewd` has its own Mattermost bot token
- `reviewd` messages the human directly out of band, usually by DM
- the main OpenClaw bot never receives approval authority
- the OpenClaw runtime never gets the `reviewd` bot token

If model inference is unavailable, `reviewd` must fall back to deterministic explanation templates rather than showing only raw shell text.

## Hook Ownership

### `register(api)`

- bootstrap synchronously
- normalize plugin config
- create broker client
- register hooks

### `before_tool_call`

- inspect candidate tool calls
- detect supported explicit `sudo`
- parse the exact post-`sudo` target command
- compute the exact target hash
- ask broker whether an exact active lease exists
- if none exists:
  - submit or refresh one pending request
  - block execution
- if an exact lease exists:
  - replace the original `sudo ...` tool call with a broker client execution path
  - keep stdout/stderr/exit code flowing through normal OpenClaw tool execution

### `after_tool_call`

- audit and observation only
- attach result metadata when an approved broker-backed call completed
- never consume or mint authority here

### `before_prompt_build`

- surface broker notes back into the session:
  - pending
  - approved
  - denied
  - revoked
  - broker unavailable

### `before_agent_start`

- compatibility path for the same note surfacing

## Supported Action Shape

The public MVP supports only explicit shell-string `sudo` requests on configured tools.

Protected request parsing rules:

- request must include an explicit `sudo` prefix
- derive the exact post-`sudo` target command string
- hash the exact target command string bytes
- do not collapse interior whitespace
- match on exact `sessionKey + toolName + targetHash`

The broker executes the stored exact target command, not any later user-supplied command string.

## Core Records

### `LeaseRequest`

- `requestId`
- `sessionKey`
- `toolName`
- `rawCommand`
- `sudoCommand`
- `targetCommand`
- `targetHash`
- `reason`
- `riskLevel`
- `summary`
- `expectedEffect`
- `riskNote`
- `surpriseNote`
- `state`
- `requestedBy`
- `createdAt`
- `updatedAt`

### `Decision`

- `approve`
- `deny`
- `revoke`

If a review adapter chooses to classify free text, it may internally reduce that text to:

- `yes`
- `no`
- `unclear`

But the broker API should still receive explicit structured decisions, not raw reply text.

### `Lease`

- `leaseId`
- `requestId`
- `sessionKey`
- `toolName`
- `sudoCommand`
- `targetCommand`
- `targetHash`
- `remainingUses`
- `expiresAt`
- `state`
- `grantedBy`
- `grantSourceId`
- `createdAt`
- `updatedAt`

## Broker API

The exact transport may be JSON-over-UNIX-socket, but the MVP must support these verbs:

- `submit_request`
- `get_request`
- `list_requests`
- `annotate_request`
- `approve_request`
- `deny_request`
- `revoke_lease`
- `get_matching_lease`
- `exec_lease`
- `get_audit`

Authorization must be transport-level, not session-text-level:

- OpenClaw runtime user may:
  - submit requests
  - query its own request / lease status
  - invoke `exec_lease` for a matching approved request
- reviewer principal may:
  - inspect requests
  - approve / deny / revoke
- root / admin may:
  - full maintenance and inspection

Recommended enforcement:

- Unix socket
- peer credential checks
- broker-side identity-to-verb mapping

## State Model

The authoritative store belongs to the broker, not the plugin.

The MVP may keep JSON if and only if:

- the broker is the only writer
- writes are atomic
- consume is atomic
- no unprivileged process can mutate authority-bearing state

Recommended store contents:

- `requests.json`
- `leases.json`
- `audit.jsonl`

Recommended authoritative location:

- `/var/lib/openclaw-lease-broker/`

The plugin may keep a local cache for UX, but that cache is never authoritative.

## Approval Model

Default approval path:

1. request is created by plugin
2. broker stores it as pending
3. reviewer decides outside OpenClaw
4. broker records exact approval or denial
5. agent retries the exact request
6. broker executes exactly once

The public contract remains intentionally narrow:

- exact command only
- single-use lease only
- finite TTL only
- explicit revoke only

Out of scope for MVP:

- pattern leases
- duration leases spanning multiple commands
- wildcard privileged sessions

## Review Adapter Model

`reviewd` is outside core authority but is part of the standard operator path.

Default adapter behavior:

- retrieve pending requests from broker
- produce explanation metadata for the human
- present request plus explanation to human
- submit explicit `approve` / `deny` / `revoke`

MVP adapter features:

- Mattermost DM delivery
- free-text `yes | no | unclear` parsing outside OpenClaw
- deterministic explanation with optional direct-provider model assistance

Later adapter features:

- transport-specific routing
- Twilio WhatsApp / SMS delivery

Important constraints:

- the adapter must not widen the approved command
- the adapter must not mutate lease scope
- the adapter must not bypass broker authorization
- explanation output must not influence exact execution semantics

## Explanation Layer

`reviewd` should produce human-facing explanation metadata for every pending request.

Input:

- exact request record

Output:

- concise summary
- expected effect
- likely risk
- “safe or surprising” hint

Constraints:

- explanation is required operator UX, not optional garnish
- may influence human presentation and routing priority only
- must not influence target hash, lease scope, broker validation, or execution semantics

Fallback:

- if model inference is unavailable, `reviewd` must still provide a deterministic summary template
- humans should never be forced to approve only raw shell text

## Credential And Secret Model

The broker does not need provider keys.

If `reviewd` performs direct provider inference, only `reviewd` gets model credentials.

The correct sharing model is:

- one canonical secret source in installer / ops
- one projection for OpenClaw gateway if OpenClaw needs model access
- one separate projection for `reviewd` if `reviewd` needs model access

Not allowed:

- the plugin scraping the gateway config for keys
- the broker reading keys from OpenClaw runtime state
- `reviewd` treating OpenClaw runtime files as its canonical source of truth

If OpenClaw uses env-backed SecretRefs, `reviewd` should receive its own env-backed projection from the same source of truth, not a runtime handoff from OpenClaw.

## Install Model

The public repo should ship two install surfaces:

### 1. Plugin Package Install

This installs the unprivileged OpenClaw plugin files into the normal plugin location.

What it gives you:

- request interception
- broker client wiring
- broker status notes

What it does not give you:

- root daemon
- root-owned state directory
- `reviewd` service
- systemd socket / service units

### 2. Host Bootstrap Install

This is a one-time privileged install step for the host.

The repo should ship a supplementary installer such as:

- `bin/openclaw-lease-broker-install-host`

That installer should:

- install `openclaw-lease-brokerd`
- install `openclaw-lease-brokerctl`
- install `openclaw-lease-reviewd`
- create root-owned state directories
- create the Unix socket / service units
- optionally create a dedicated review service user
- install example config and env files

The plugin must not attempt to self-escalate or silently self-install root components.

### Startup Behavior

If the plugin is installed but host bootstrap is missing:

- plugin loads
- privileged requests fail closed
- user-facing note explains that the broker is unavailable and host bootstrap is required

This is better than pretending the plugin can provide a real security boundary by itself.

## Installer UX

The installation UX should stay simple:

1. install the plugin package
2. run the one-time host bootstrap as root
3. configure transport and provider projection for `reviewd`

Reasoning:

- root-owned sockets, services, and state cannot be created safely by an unprivileged plugin
- forcing a separate host bootstrap keeps the trust boundary explicit
- manual CLI approval remains the fallback path, but Mattermost review is installed by default in MVP

The ideal ergonomic shape is not “run some mysterious thing first.” It is:

- plugin install is normal OpenClaw packaging
- host bootstrap is one explicit documented command
- after that, the plugin works end to end

## Example Flows

### Exact Approval

1. Agent attempts `sudo systemctl restart openclaw-gateway.service`.
2. Plugin detects explicit sudo, computes exact target hash, submits request, and blocks.
3. Reviewer sees pending request in `openclaw-lease-brokerctl` or adapter.
4. Reviewer approves.
5. Broker creates one exact single-use lease with finite TTL.
6. Agent retries the same command.
7. Plugin asks broker to execute the matching lease.
8. Broker validates the lease, atomically consumes it, and runs the stored exact target command as root.
9. Stdout, stderr, and exit code flow back through the normal OpenClaw tool path.

### Denial

1. Agent attempts a protected command.
2. Plugin submits request and blocks.
3. Reviewer denies it.
4. Plugin surfaces the denial state and keeps the action blocked.

### Revocation

1. An active exact lease exists.
2. Reviewer or admin revokes it.
3. Broker marks the lease revoked immediately.
4. Any later execution attempt fails closed.

### Mattermost DM Approval

1. Agent attempts a protected `sudo` command.
2. Plugin submits the exact request to the broker and blocks the first attempt.
3. `reviewd` sends a DM from its separate Mattermost bot with:
   - the exact command
   - summary
   - expected effect
   - risk note
4. Human replies conversationally, for example `do it`.
5. `reviewd` classifies that reply as `yes`.
6. `reviewd` sends one structured approval to the broker for the newest matching pending request in that DM.
7. Agent retries the same command.
8. Broker executes the exact command once as root and returns real stdout / stderr / exit status.

### Manual Fallback

1. Host bootstrap installs broker + `reviewd` + CLI.
2. `reviewd` may still be unavailable or waiting on transport setup.
3. Reviewer uses `openclaw-lease-brokerctl list` and `approve`.
4. System stays functional without weakening the trust boundary.

## Security Invariants

- The plugin stays unprivileged.
- Only the broker owns authoritative approval state.
- Only the broker may execute approved privileged commands.
- Broker approval state must not be mutable by the OpenClaw runtime user.
- Exact single-use approvals are the default because they are easy to reason about and audit.
- Lease TTL must stay finite.
- Consume must be atomic.
- Revocation and expiry fail closed.
- Exact target command bytes are immutable once approved.
- Stdout, stderr, and exit code must come from the real privileged command path.
- Raw OpenClaw session text is never authoritative approval input.
- If `openclaw-scanner` is also installed, only one plugin should own interception for a given protected tool path.

## Public Repo Shape

Public repo:

- `README.md`
- `SPEC.md`
- `openclaw.plugin.json`
- `examples/`
- `src/`
- `bin/`
- `test/`

Public repo should eventually ship:

- plugin client
- broker daemon
- reviewd
- broker CLI
- sample host bootstrap assets
- sample systemd units

Sibling ops repo:

- `openclaw-lease-broker-ops`
- per-environment configs
- provider secret projection
- runbooks
- smoke scripts and evidence

## MVP Vs Next

### MVP

- plugin client
- root broker daemon
- `reviewd` with deterministic explanation plus direct-provider LLM option
- local admin CLI
- exact single-use root execution
- root-owned authoritative state
- Mattermost DM review with separate bot token
- free-text `yes | no | unclear` parsing outside OpenClaw
- manual approve / deny / revoke fallback
- public spec and install story

### Immediate Next Step

- stronger explanation quality and routing
- Twilio WhatsApp / SMS transport

### Later

- dedicated non-root review service principal by default
- richer audit export
- structured higher-level admin action templates
- stronger sandbox / isolated-exec primitives

## Non-Goals

- Mattermost-first product framing
- OpenClaw approving itself through in-session reply parsing
- making `openclaw` a general sudoer
- wildcard or regex privileged sessions in public MVP
- custom approval UI inside the plugin
- provider-specific secrets in plugin config
- pretending plugin-only install is a real security boundary
