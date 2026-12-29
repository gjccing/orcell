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
4. Create a Discord bot, invite it to the target server, enable Message Content Intent, and copy `.env.example` to `.env`.
5. Do not commit `.env` or real credentials.

This repository does not register accounts, create API keys, or pay for provider access.
