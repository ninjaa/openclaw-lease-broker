# AGENTS.md — OpenClaw Lease Broker Plugin

Instructions for AI coding agents working in this repo.

## Goal

Design and implement `openclaw-lease-broker` as a generic OpenClaw plugin for approval-gated privileged command execution.

Current deliverable baseline:

- keep [README.md](/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker/README.md) and [SPEC.md](/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker/SPEC.md) aligned with the code
- keep `package.json`, `openclaw.plugin.json`, `src/`, and `test/` aligned with the public plugin contract
- keep deployment-specific configs, runbooks, and smoke notes out of this public repo; they belong in the sibling ops repo `openclaw-lease-broker-ops`
- keep the public MVP very small: exact-command approvals only, with scanner-style `yes | no | unclear` intent flow

---

## Core Mottos

- Excellence + Patience + Clarity = Acceleration
- LLM + MLOps = ARR

---

## Repo Context

Repo root:

- `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker`

Primary references:

- OpenClaw plugin types: `/home/debian/openclaw-upgrades/repo/clawdbot/src/plugins/types.ts`
- Hook runner: `/home/debian/openclaw-upgrades/repo/clawdbot/src/plugins/hooks.ts`
- Scanner reference: `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-scanner/`
- Security plugin reference: `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-security-plugin/`

Key patterns to borrow from scanner and scanner-ops:

- synchronous `register(api)` bootstrap
- hard enforcement in `before_tool_call`
- observational lifecycle work in `after_tool_call`
- prompt-context reconciliation in `before_prompt_build`
- LLM intent classification with `yes | no | unclear`
- clean public plugin surface in one repo, deployment specifics in a separate ops repo

---

## Repo-Specific Design Guardrails

When editing this repo, preserve these current design decisions unless the user explicitly changes direction:

- Prefer JSON-backed request and lease state over SQLite for MVP.
- Default to exact-command, single-use leases.
- Treat approval intent as only `yes`, `no`, or `unclear`.
- Do not overload `no` with revoke semantics. Revocation should be explicit.
- Keep duration, prefix, and pattern leases out of the public MVP unless the user explicitly expands scope.
- Keep the plugin unprivileged. Privileged policy changes belong in a helper or sidecar.
- Keep the public repo generic. Mattermost is only an example external approval transport, not the core product contract.
- Do not keep ops-only material in this repo once a sibling ops repo exists.
- Treat TTL ceilings as deployment policy, not a universal product invariant.
- Keep the public config surface minimal: `commandFields`, `requireExplicitSudoPrefix`, `approvalIntentModel`, `approvalTtlSec`, `storeDir`, and `auditFile`.
- If `openclaw-scanner` or `openclaw-security-plugin` is also installed, avoid double-approval ownership for `sudo` `exec_command` paths.

### Release Gate

Do not publish this package to npm until these are addressed:

- Add real peer-credential authorization on the broker sockets. File mode alone is not enough. In particular, `exec_lease` must verify the caller UID instead of trusting any process that can reach `request.sock`.
- Stop exposing `leaseId` and `sessionKey` in process arguments during broker execution. Move that handoff off the command line before treating the package as release-ready.
- Update the real deployment consumer to install from package/bin resolution instead of the source-tree fallback currently used by `dev-security` `stackctl-core`. Publishing should have an actual consumer before cutting a public npm release.

---

## VPS Environment

Useful shared paths from the coding-agent template:

| What | Path |
|------|------|
| Workspace root | `/home/debian/clawd/` |
| Project repos | `/home/debian/clawd/home/Workspace/` |
| Canonical `phorge` repo | `/home/debian/clawd/home/Workspace/phorge-cli` |

---

## Task Management: Phorge Wrapper

Use `phorge` CLI as the default task/wiki interface. Do not build new automations directly on raw Conduit calls unless there is a bootstrap or break-glass reason.

Examples:

```bash
phorge task list --status open
phorge task show T123
phorge help
phorge help task
```

Identity policy:

- Do not create normal tickets as `admin`.
- Use `hal` by default.
- Use `ninjaa` only when explicitly requested by the user.

---

## Oracle: Consulting Other AI Models

Use oracle when stuck, when you want a second opinion, or when reviewing complex code/design.

### GPT-5.4 Pro (browser, fixed port)

```bash
npx -y @steipete/oracle --engine browser --remote-chrome 127.0.0.1:9223 --model gpt-5.4-pro -p "your prompt"
```

With files:

```bash
npx -y @steipete/oracle --engine browser --remote-chrome 127.0.0.1:9223 --model gpt-5.4-pro \
  --file /path/to/file \
  -p "Review this file"
```

If browser is not running yet:

```bash
npx -y @steipete/oracle --engine browser --browser-manual-login --browser-keep-browser --browser-port 9223 -p "hello"
```

After login, keep the browser open and switch back to `--remote-chrome 127.0.0.1:9223`.

Local fallback when `npx` is busted:

```bash
node /home/debian/clawd/home/Workspace/oracle/dist/bin/oracle-cli.js --engine browser --remote-chrome 127.0.0.1:9223 --browser-model-strategy current -p "your prompt"
```

### Gemini 3.1 Pro Preview

```bash
npx -y @steipete/oracle --model gemini-3.1-pro-preview --file <files> -p "your prompt"
```

Tips:

- Use `gemini-3.1-pro-preview`.
- `gpt-5.4-pro` requires `--engine browser` plus `--remote-chrome`.

---

## Workflow

For substantial work:

1. Check for an existing Phorge ticket before starting.
2. Create an execution plan from `.agents/template/PLAN.md`.
3. Save active plans under `.agents/plans/<task-id>/PLAN.md`.
4. Keep the plan current as work proceeds.
5. Commit incrementally with `T<id>` in the commit message when there is a relevant ticket.
6. Update the ticket when done if the user wants task-tracking follow-through.

If the task is small, a full plan may be unnecessary. For multi-step design or implementation work, use the plan.

---

## Internal Working Notes

This repo now carries a local `.agents/` workspace for agent notes and plan templates.

Guidelines:

- Store active notes under agent-specific paths such as `.agents/codex/` or `.agents/claude/`.
- Use topical filenames.
- Keep short-lived findings, command transcripts, TODOs, and handoff notes there when helpful.
- Do not treat `.agents/` scratch notes as the source of truth for product policy.
- Durable guidance belongs in `AGENTS.md`, `SPEC.md`, code comments, tests, tickets, or formal docs.

---

## Automation Bias Controls

Agents default to action over deliberation. Use these controls:

1. Classify before acting: local-only versus external-facing. External-facing changes need user confirmation first.
2. Never file issues, PRs, or comments on external repos without explicit user approval.
3. When you hit infra or tooling problems, ask whether to fix, assign, or skip instead of assuming ownership.
4. Pause at the boundary between research and external action.
5. In collaborative planning or design work, stop for feedback at sensible checkpoints instead of racing ahead.
6. If automation causes harm, track it in Phorge with root cause and corrective action.

---

## OpenClaw Plugin Hooks Reference

From scanner/security-plugin research:

- `register(api)` — synchronous plugin registration
- `before_tool_call` — async, can intercept, modify, allow, or block tool calls
- `after_tool_call` — async, fire-and-forget observation
- `before_prompt_build` — async hook before the next model call

---

## References

- [README.md](/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker/README.md)
- [SPEC.md](/home/debian/clawd/home/Workspace/moltpod/security/openclaw-lease-broker/SPEC.md)
- `/home/debian/openclaw-upgrades/repo/clawdbot/src/plugins/types.ts`
- `/home/debian/openclaw-upgrades/repo/clawdbot/src/plugins/hooks.ts`
- `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-scanner/`
- `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-scanner-ops/`
- `/home/debian/clawd/home/Workspace/moltpod/security/openclaw-security-plugin/`
