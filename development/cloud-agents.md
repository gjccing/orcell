# Cloud Agent interfaces

This note records the programmatic interfaces confirmed for Phase 10.5.9.6. It does not mark the phase PASS.

## Cursor Cloud Agents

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

## User preparation

1. Create a Cursor API key with Cloud Agents access and set `CURSOR_API_KEY`.
2. Confirm the Cursor named environment `Orcell` is visible to that key through `GET /v1/environments`.
3. Sign in to Codex with ChatGPT if Codex Cloud is required, then record the Codex environment id in `development/workflow.xml`. Do not paste the name `Orcell` as the id.
4. Create a Discord bot, invite it to the target server, and enable Message Content Intent. Save credentials outside the repository:
   ```sh
   mkdir -p "$HOME/.config/orcell"
   chmod 700 "$HOME/.config/orcell"
   cp .env.example "$HOME/.config/orcell/development.env"
   chmod 600 "$HOME/.config/orcell/development.env"
   # Fill the file using your editor; never commit it.
   ```
5. Install a local Docker engine and prepare the verification image: `docker pull node:24-bookworm`. The production workflow blocks if that image is unavailable. Tests run in a disposable copy of the candidate, without the repository's Git directory, runtime state, host home directory, or provider credentials mounted. The install step needs package network access; later checks use an isolated network.
6. Start the controller from a clean formal branch, using the actual plan path:
   ```sh
   pnpm run build
   node --env-file="$HOME/.config/orcell/development.env" bin/orcell.mjs exec development/workflow.xml ./development/plans/next.md
   ```
   Reply to Discord using the exact displayed decision ID, for example `accept-run-123: accept`. Restart with the same plan path (and run ID if multiple runs exist). Never delete a pending intent or stale workspace lock to force a retry.

Live behavior is still unverified. Remote launch receipts are recorded before polling for Cursor. If a remote outcome is uncertain, the workflow blocks instead of starting a duplicate cloud task. A forced interruption may require manual reconciliation. The Codex environment ID and confirmed CLI capability are required for live use; fixture-only local branch markers are not accepted as live evidence.

This repository does not register accounts, create API keys, or pay for provider access.
