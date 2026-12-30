# Cloud Agent interfaces

This note records the programmatic interfaces confirmed for Phase 10.5.9.6. It does not mark the phase PASS.

## Cursor Cloud Agents (legacy, not used by the default workflow)

Confirmed official interface: Cloud Agents API v1 at `https://api.cursor.com`.

- Authentication: API key as Bearer or Basic. A Cursor subscription is not assumed to include API access.
- Start: `POST /v1/agents` with `autoCreatePR: false` and `workOnCurrentBranch: false`.
- Named environment: `env: { type: "cloud", name }`. The display name `Orcell` is resolved with `GET /v1/environments?named=true`. The name is not treated as an API id.
- Session identity: agent id `bc-<uuid>`. Run identity: `run-<uuid>`.
- Result: `GET /v1/agents/{id}/runs/{runId}` until `FINISHED`, `ERROR`, `CANCELLED`, or `EXPIRED`.
- Resume: `POST /v1/agents/{id}/runs` with a follow-up prompt on the same agent id.
- Cancel: `POST /v1/agents/{id}/runs/{runId}/cancel`.
- Usage: `GET /v1/agents/{id}/usage`. Unknown usage stays unknown.
- Quota: HTTP 429 uses `Retry-After` or `X-RateLimit-Reset` when present.

The local `cursor-agent` CLI is not the Cloud Agent.

## Codex Cloud

Confirmed from the official Codex changelog:

- `codex exec --cloud` starts a Cloud task.
- Cloud threads can be resumed.
- `--json` streams JSONL events.
- `--env <ENV_ID>` takes an environment id. The display name `Orcell` is not an environment id.

The current public CLI reference pages omit `--cloud` and `--env` from the flag tables. Live Codex Cloud use therefore confirms `codex exec --help` before launch. If `--cloud` or `--json` is absent, the adapter returns `cloud_interface_unconfirmed`.

Unconfirmed:

- A public REST API for ChatGPT Codex Cloud named environments.
- Codex Cloud cancel.
- That a ChatGPT subscription includes Cloud API access. Changelog notes require ChatGPT login; an API key is not accepted for Cloud.

The local `codex exec` command without `--cloud` is not the Cloud Agent. OpenAI Agents API sessions are a different product and are not used here.

## User preparation (Codex-only workflow)

Planner and Reviewer use the local `codex exec` CLI. Developer and repair use
`codex exec --cloud` in the same developer thread for that phase. Pass `--model` and `--env` only when starting the thread.
Cloud resume inherits both settings from the thread. All roles use
ChatGPT sign-in; do not set a Cursor API key or an OpenAI API key for this workflow.

The default role models in `development/workflow.xml` are `gpt-6-luna` for
planning, `gpt-6.3-astra` for development and repairs, and `gpt-6.2-sol`
for independent review. Model access depends on the account and CLI rollout.
The Cloud adapter requests the configured model with `--model`; effective
Cloud model selection still requires live verification. There is no automatic
model or provider fallback.

1. Update the Codex CLI and sign in using `codex login`. Run
   `codex login status` and `codex exec --help`; the latter must show
   `--cloud`, `--env`, `--json` and `resume`.
2. In [Codex Cloud settings](https://chatgpt.com/settings/codex-cloud), create or
   publish an environment connected to `gjccing/orcell`. It must be able to
   fetch the formal branch and push a separate candidate branch. Do not grant
   authority to push main or the formal branch. Obtain the published environment
   ID, not its display name. Set `ORCELL_CODEX_ENVIRONMENT_ID` in the local
   project-root `.env`. The CLI capability and ID are checked before spending
   a planner invocation; live environment access is not proven by these checks.
3. Keep existing Discord credentials in the local `.env` and ensure Git ignores it.
   No provider credentials need to be copied into the cloud environment.
4. The local controller verifies the confirmed candidate using the host's
   `pnpm`, then commits, reviews and pushes the formal branch. The developer
   writes regression tests but does not execute them. Reviewer receives the full
   verified candidate diff and returns only structured findings. The controller
   builds repair requests from those findings or bounded diagnostic excerpts;
   full verification logs remain available for audit. Oversized diffs stop
   before reviewer invocation rather than being silently truncated. All roles wait or stop on quota exhaustion instead of
   switching providers.

Once the environment is configured and the local branch is clean and current:
```sh
pnpm run build
(set -a; . ./.env; set +a; orcell exec development/workflow.xml ./development/plans/self-hosting.md run-codex-selfhosting-1)
```
Keep the same explicit run ID when restarting. Use a new run ID when migrating
from an earlier Cursor experiment unless its checkpoint has been explicitly
reconciled. Keep all old logs and checkpoints. Do not delete pending intents.
Reply to Discord using the exact displayed decision ID.

Live Codex Cloud startup, repository permissions, candidate push and resume
must still be verified with the owner's configured environment. Fixture-only
branch markers are not accepted as live evidence. If remote outcome is
uncertain, stop for reconciliation. This repository does not register accounts,
create API keys, or pay for provider access.

### Recovery and manual intervention

Failed checks and requested changes go back to the original developer. Codex
developer and reviewer network failures with a recorded terminal failure use
bounded backoff within the run budget. A disconnected stream without a terminal
failure stops for reconciliation. Quota recovery uses the configured wait window.
Git conflicts, exhausted retries and exhausted budgets need an owner decision.
