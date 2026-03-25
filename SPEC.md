# OpenClaw Lease Broker Spec

## Summary

`openclaw-lease-broker` is a small OpenClaw plugin that blocks explicit `sudo` command execution until an exact approval exists, then rewrites the approved retry to a bundled helper so the exact approved target command runs through normal OpenClaw tool flow.

The public MVP is intentionally narrow:

- exact `sudo` detection
- exact pending request state
- `yes | no | unclear` approval resolution
- exact single-use lease
- bundled helper plus sample sudoers wiring
- lock-backed JSON state and audit log

It is not a Mattermost workflow product. Approval transport is in-session first, with optional adapters behind the core contract.

## Design Goal

Match the cleanliness of scanner’s exact approval loop, specialized to occasional privileged shell commands that must actually run end to end.

The north star is:

1. block the first protected attempt
2. resolve a trusted human reply as `yes | no | unclear`
3. allow one exact approved retry only after `yes`
4. rewrite that retry to the bundled helper
5. let the helper validate, consume, and execute the exact stored target command with inherited stdio

## Mental Model

```mermaid
flowchart TD
    A[Agent issues sudo command] --> B{Explicit supported sudo form?}
    B -- no --> C[Allow normal tool flow]
    B -- yes --> D[Check exact active lease]
    D -- match --> E[Rewrite retry to helper invocation]
    D -- no match --> F[Create or refresh pending request and block]
    F --> G[Trusted human reply or manual decision]
    G --> H{yes / no / unclear}
    H -- yes --> I[Grant one exact lease]
    H -- no --> J[Record denial]
    H -- unclear --> K[Keep request pending]
    I --> L[Agent retries exact sudo command]
    L --> E
    E --> M[Helper validates and atomically consumes lease]
    M --> N[Helper executes stored exact target command as root]
    N --> O[stdout/stderr/exit code flow through exec tool]
    O --> P[after_tool_call records audit metadata only]
```

## Hook Ownership

### `register(api)`

- bootstrap synchronously
- normalize config
- initialize persistent state
- register hooks

### `before_tool_call`

- inspect candidate tool calls
- detect supported explicit `sudo`
- parse the exact target command string
- compute the exact target hash
- allow only if an exact active lease matches `sessionKey + toolName + targetHash`
- otherwise record one pending request and block
- on exact approved retry, rewrite the tool param to:
  - `sudo <helperPath> exec --lease-id <leaseId>`

### `after_tool_call`

- audit-only
- observe the helper-backed approved call result
- do not consume the lease here

### `before_prompt_build`

- surface approval, denial, or revocation notes back into the session
- keep the agent informed without inventing a custom approval UI

### `before_agent_start`

- legacy prompt-build compatibility for the same approval state surfacing

### `before_message_write`

- optional in-session capture of candidate approval replies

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
- `state`
- `createdAt`
- `updatedAt`

### `Decision`

- `yes`
- `no`
- `unclear`
- `revoke` as a separate explicit control path, not an overloaded `no`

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

## Bundled Helper Contract

The bundled helper is part of the public product.

- helper subcommand: `exec`
- helper CLI accepts only:
  - `--lease-id <leaseId>`
- helper must not trust CLI-supplied:
  - `approvedCommand`
  - `sessionKey`
  - `toolName`
  - `storeDir`
- helper reads its config from a fixed install location or root-owned helper config file
- helper validates the lease, atomically consumes it, and executes the stored exact target command with inherited stdio

The helper is the security-critical consume point. `after_tool_call` is not.

## Matching Semantics

Protected action matching is exact:

- detect a supported explicit `sudo` prefix
- derive the exact post-`sudo` target command string
- hash those exact target command string bytes
- do not collapse interior whitespace
- lease match is exact `sessionKey + toolName + targetHash`
- helper executes the stored exact target command, not any command passed later on the CLI

Mutation, replay, expiry, or revoke invalidates the approval.

## Approval Semantics

The public contract is simple:

- `yes` grants one exact lease
- `no` denies the request
- `unclear` leaves the request pending

Default shape:

- the first attempt blocks
- a trusted human reply is reviewed as `yes | no | unclear`
- the exact command is allowed once only after `yes`

The public repo may also accept explicit manual decisions through plugin methods. Optional transports sit behind that boundary.

## State And Audit Files

State storage is JSON for MVP:

- `requests.json`
- `leases.json`
- `audit.jsonl`
- `.state.lock/`

Audit events:

- `request_created`
- `lease_granted`
- `request_denied`
- `lease_used`
- `lease_revoked`
- `approved_tool_result_observed`

SQLite is intentionally out of scope for the public MVP.

Helper and plugin share JSON state, so enforcement-critical reads and writes must reload from disk and serialize mutation with a state lock. Long-lived in-memory state is not authoritative.

## Trust Model

If helper validation depends on plugin state owned by the OpenClaw runtime Unix user, this is a soft boundary only.

That MVP is still honest if documented as agent-control rather than hostile-local-user containment:

- prevents autonomous privileged execution by the agent without approval
- keeps approvals exact and auditable
- does not hard-contain a malicious local runtime Unix user

A future hardening path may move lease authority to root-owned state or a tiny root daemon, but that is not required for MVP.

## Config Model

Keep the public plugin schema small:

- `enabled`
- `interceptTools`
- `commandFields`
- `requireExplicitSudoPrefix`
- `approvalIntentModel`
- `approvalTtlSec`
- `helperPath`
- `helperInvoker`
- `storeDir`
- `auditFile`

Recommended default:

- `approvalTtlSec = 900`

This is a default, not a universal protocol limit.

The helper’s root-owned config file is install-time wiring, not plugin public schema.

## Adapter Model

Core owns:

- protected command detection
- request creation
- exact matching
- lease grant / deny / revoke
- approval-intent contract
- bundled helper rewrite
- JSON state and audit

Default transport:

- in-session approval first

Optional adapters own:

- how a trusted human is reached outside the session
- how notifications are delivered
- channel-specific auth / routing
- optional Mattermost integration

Mattermost is one possible adapter, not the public product identity.

## Reflection Summary

An optional reflection layer may produce human-facing advisory metadata.

Input:

- exact request record

Output:

- concise summary
- expected effect
- risk note
- “safe or surprising” hint

Constraints:

- advisory only
- may influence human presentation and routing priority only
- must not influence lease key, helper validation, or `yes | no | unclear` semantics

## Security Invariants

- The plugin stays unprivileged.
- `sudo` may invoke only the helper binary and fixed subcommand.
- Exact single-use approvals are the default because they are easy to reason about and audit.
- Lease TTL must stay finite.
- Helper-side consume is atomic within the chosen state model.
- Revocation and expiry fail closed.
- Exact target command bytes are immutable once approved.
- Stdout, stderr, and exit code must come from the real privileged command path.
- If `openclaw-scanner` is also installed, only one plugin should own approval for a given `sudo exec_command` path.

## Public Repo Shape

Public repo:

- `README.md`
- `SPEC.md`
- `openclaw.plugin.json`
- `examples/`
- `src/`
- `bin/`
- `test/`

Sibling ops repo:

- `openclaw-lease-broker-ops`
- per-environment configs
- transport-specific adapters
- runbooks
- smoke scripts and evidence

## Example Flows

### Exact Approval

1. Agent attempts `sudo systemctl restart openclaw-gateway.service`.
2. `before_tool_call` detects explicit sudo, parses the exact target, finds no active exact lease, stores one pending request, and blocks.
3. Trusted human reply resolves to `yes`.
4. Plugin grants one exact single-use lease with finite TTL.
5. Agent retries the same command.
6. `before_tool_call` finds the exact active lease and rewrites the tool param to:
   - `sudo <helperPath> exec --lease-id <leaseId>`
7. Helper validates the lease, atomically consumes it, and runs the stored exact target command as root.
8. Stdout, stderr, and exit code flow through the normal OpenClaw exec path.
9. `after_tool_call` records audit metadata only.

### Denial

1. Agent attempts a protected command.
2. Plugin records the request and blocks.
3. Trusted human reply resolves to `no`.
4. Plugin keeps the action blocked and surfaces the denial note.

### Revocation

1. An active exact lease exists.
2. A trusted actor triggers explicit revoke.
3. Plugin marks the lease revoked immediately.
4. Any helper execution attempt for that lease fails closed.

## Install-Time Example

Example sudoers shape:

```sudoers
openclaw ALL=(root) NOPASSWD: /usr/libexec/openclaw-lease-broker-helper exec --lease-id *
```

The important invariant is that `sudo` grants only the helper binary and fixed subcommand, with the lease id as the only variable argument.

## Non-Goals

- Mattermost-first product framing
- SQLite
- duration, prefix, pattern, or regex leases in public MVP
- custom approval UI
- generic transport config in the public plugin schema
- provider-specific secrets or deployment files in the public repo
