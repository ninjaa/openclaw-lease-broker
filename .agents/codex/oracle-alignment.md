# Oracle Alignment

Public repo cut line after oracle review:

- exact-command, single-use approvals only
- no public duration or prefix lease support
- no Mattermost transport config in core
- no helper socket config in the public schema
- scanner-style naming: `approvalIntentModel` and `approvalTtlSec`
- keep ops and deployment material in the sibling `openclaw-lease-broker-ops` repo

Implementation note:

- the public core can expose a conservative trusted-reply classifier boundary
- richer model-backed `yes | no | unclear` review should be wired in through that boundary instead of hard-coding a transport
