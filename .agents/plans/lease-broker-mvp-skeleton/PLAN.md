# Coding Agent Execution Plan
_Current implementation status plus next execution phases._

## Metadata
- **Owner:** Codex
- **Created:** 2026-03-24
- **Last Updated:** 2026-03-24
- **Repo:** `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker`
- **Policy:** `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker/AGENTS.md`

## Status Snapshot

Implemented in the public repo now:

- exact `sudo` detection on `exec_command`
- exact pending request creation
- exact single-use lease grant / deny / revoke / consume
- JSON-backed `requests.json`, `leases.json`, `audit.jsonl`
- conservative trusted-reply classifier boundary with injectable reviewer
- public README, SPEC, config schema, example config
- sibling ops repo scaffold at `../openclaw-lease-broker-ops`

Not implemented end-to-end yet:

- automatic transcript-driven approval review inside the real OpenClaw session loop
- any external operator transport adapter such as Mattermost
- any deployment-specific privileged helper
- cross-repo smoke tests covering public plugin plus ops adapter

## Observable Success Condition For Public MVP

The public repo should remain a small scanner-shaped plugin:

1. block the first explicit `sudo` attempt
2. store one exact pending request
3. resolve `yes | no | unclear`
4. allow one exact retry only on `yes`
5. consume the lease after use

## Execution Phases

### Phase 1: Public Core
Status: complete

- hook wiring in `src/index.mjs`
- config normalization in `src/config.mjs`
- exact command detection in `src/command.mjs`
- JSON state in `src/state.mjs`
- approval-intent boundary in `src/approval-intent.mjs`
- tests in `test/*.test.mjs`

Acceptance:

- `node --test ./test/*.test.mjs` passes

### Phase 2: Real Session Approval Review
Status: next

Goal:

- wire scanner-style trusted human reply review into real session context instead of only exposing `resolveTrustedReply()`

Concrete work:

- inspect available OpenClaw session/transcript access points
- decide the least-coupled place to read the latest trusted human reply
- call the injected approval reviewer from the real hook flow
- prepend exact approval or denial notes automatically

Acceptance:

- a real OpenClaw session can block the first protected command
- a trusted human reply of `yes` unblocks one exact retry without manual method calls

### Phase 3: Ops Adapter Repo
Status: next

Goal:

- implement deployment-specific operator transport outside the public repo

Concrete work:

- decide whether `openclaw-lease-broker-ops` remains private-only or becomes a publishable adapter repo
- add transport-specific config examples
- add operator reconciliation or webhook handling there
- feed the public core via `applyApprovalIntent()` or `resolveTrustedReply()`

Acceptance:

- ops repo can drive approvals without putting Mattermost logic in the public plugin package

### Phase 4: Deployment Enforcement
Status: later

Goal:

- decide the real privileged enforcement boundary

Concrete work:

- determine whether a helper is required at all for the first usable deployment
- if yes, publish a concrete helper contract in ops material first
- make grant / revoke cleanup explicit and testable

Acceptance:

- deployment behavior is documented and revocation is operationally real

### Phase 5: Cross-Repo Smoke
Status: later

Goal:

- validate the public plugin and ops adapter together

Concrete work:

- add smoke procedures under `../openclaw-lease-broker-ops/smoke`
- exercise block -> approve -> retry -> consume -> revoke paths

Acceptance:

- one documented smoke path proves the full flow

## Decision Log

- **Decision:** Public MVP is exact-command only.
  - **Rationale:** Keeps the mental model scanner-shaped and removes unnecessary security surface.
- **Decision:** Mattermost belongs outside the public plugin repo.
  - **Rationale:** Transport is deployment opinion, not the public contract.
- **Decision:** Public schema stays minimal.
  - **Rationale:** Avoids baking helper or transport details into the OSS surface before they are real.

## Verification

- `node --test ./test/*.test.mjs`
