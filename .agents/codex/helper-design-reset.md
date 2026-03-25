## 2026-03-24 helper design reset

Why this note exists:
- The repo was drifting into untested helper edits without a clean plan.
- The correct oracle path for this repo is the local browser-backed oracle on `127.0.0.1:9223`, per `AGENTS.md`.
- `cass` confirms the standard working pattern is `oracle --engine browser --remote-chrome 127.0.0.1:9223 --model ...`.

Current state:
- There are local, uncommitted helper-related edits under `src/`, `bin/`, `package.json`, and `openclaw.plugin.json`.
- Those edits are not yet validated by tests and should be treated as provisional.
- The main unresolved design issue is the trust boundary: a root helper that trusts `openclaw`-owned lease state is functional, but not a hard defense against deliberate local tampering by the runtime Unix user.

Immediate next steps:
1. Re-run oracle with the browser-backed `9223` flow and file attachments.
2. Use the oracle answer to decide the exact helper contract and whether the current provisional edits should be kept, reshaped, or discarded.
3. Only after that: align code, tests, README, and SPEC together.
4. Do not smoke-test until the unit tests cover the helper path and the docs explain the trust assumption clearly.
