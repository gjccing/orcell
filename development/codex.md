# Codex adapter

Local development adapter for one Codex CLI invocation. It is an ordinary JavaScript step. It does not change Orcell language, runtime, package exports or CLI commands.

Planner and reviewer prompt, schema, Git scope and verdict rules live in `development/lib/roles.mjs` and `development/lib/git-review.mjs`. The adapter only runs the agent process, parses output, validates an optional caller schema, and reports cancellation or recovery.

## Verified executable

Checked on this machine without launching a model:

| Item | Value |
| --- | --- |
| Command | `codex` |
| Version | `codex-cli 0.163.0` |
| Resolved path | `~/.nvm/versions/node/v24.3.0/bin/codex` |
| Native binary | `@openai/codex-darwin-x64` `codex-cli 0.163.0` |

`codex --help`, `codex exec --help`, `codex exec resume --help` and the official non-interactive documentation were used. No model turn was started.

## Invocation contract

The step spawns a fixed argument vector with `shell: false`. A new session uses:

```text
codex exec --sandbox read-only -c approval_policy=never --json --color never -C <cwd> [--output-schema <schema>] [-m <model>] -
```

A resume uses the same verified flags before the subcommand:

```text
codex exec --sandbox read-only -c approval_policy=never --json --color never -C <cwd> [--output-schema <schema>] [-m <model>] resume <sessionId> -
```

- `codex exec` is the verified non-interactive command.
- `-` reads the prompt from stdin.
- `--sandbox read-only` is a verified exec flag. Resume rejects `--sandbox` after the subcommand, so the adapter places sandbox and `-C` before `resume`. Official docs say resume reuses the session sandbox and that `-C` or `--sandbox` may be passed before `resume`.
- `codex exec` rejects `--ask-for-approval`. The adapter sets `approval_policy=never` through `-c`.
- `--output-schema <FILE>` is used only when the caller supplies a schema.
- `--json` makes stdout a JSONL event stream. Official docs list `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*` and `error`. The session id is `thread.started.thread_id`.
- `-m` / `--model` is a verified exec flag. The adapter passes it only when the caller supplies `model`.
- `--ephemeral` is not used, so a returned session id can be resumed later.
- No workflow input can add flags. There is no retry and no provider switch.

## Step input

```json
{
  "prompt": "string",
  "cwd": "string",
  "schema": {},
  "model": "string",
  "sessionId": "string"
}
```

`prompt` and `cwd` are required. `schema`, `model` and `sessionId` are optional. Invalid input is rejected before spawn. An illegal or unsupported schema is rejected before spawn. Each invocation compiles the caller schema in a fresh Ajv instance so `$id` values cannot leak across calls. A resume `sessionId` must be a Codex UUID or thread name and must not start with `-`, because values such as `--last` are CLI flags.

## Structured result

Success:

```json
{ "ok": true, "text": "...", "output": {}, "sessionId": "..." }
```

If a schema is supplied, `output` is the validated JSON value. Otherwise `output` is the final agent text. `sessionId` is the verified `thread_id` or `null`. The adapter does not invent a session id. On resume success, the returned session id must match the requested id. A mismatch is a structured failure and does not start a new session or rerun the agent.

Failure:

```json
{
  "ok": false,
  "failure": {
    "kind": "unknown_failure",
    "detail": "invalid_structured_output",
    "retryAt": null
  },
  "sessionId": null
}
```

`failure.kind` is `quota_exhausted`, `rate_limited`, `network_error` or `unknown_failure`. Schema validation uses Ajv with no type coercion, default filling or unknown-field removal. A schema or response failure does not rerun the agent.

A success result requires an explicit turn sequence: `turn.started`, then that turn's agent message, then `turn.completed`. The adapter rejects an agent message outside a turn, a duplicate `turn.completed`, or a new `turn.started` before the previous turn completed. A previous turn's completion event is not enough. Exit code 0, partial JSONL, a missing completion event, or an agent message after a failure is not success.

Cancellation still throws the runtime cancellation reason.

## Recovery contract

Classification uses only structured `code` fields on `error` and `turn.failed` events. The adapter scans every failure event so an earlier generic error cannot hide a later quota, rate-limit or network code.

`failure.retryAt` is either a UTC ISO 8601 instant ending in `Z` or `null`. Absolute values are accepted only from structured `retryAt` or `reset_at` fields that already use that form and name a real calendar date. A relative wait is converted only from `retry_after_seconds` when the resulting timestamp is in range. Overflow, unknown units, offsets and illegal timestamps become `null` and do not throw.

Live Codex JSONL field layout is still unverified. The recovery parser therefore stays conservative until a live event sample is confirmed.

## Record capture for 10.5.9

This phase does not persist run records. The adapter result currently exposes the final text, validated output and session id. It does not return the complete raw JSONL stdout, so an external caller cannot recover the full original response from the step result.

A later 10.5.9 controller will need an explicit capture path for:

- the complete prompt written to stdin
- the raw JSONL stdout
- `sessionId` from `thread.started.thread_id`
- the caller `model`, or the CLI default when `model` is omitted

Timers, checkpoints, restart and full prompt or response persistence belong to 10.5.9.

## Output limits and cancellation

Stdout and stderr are drained and captured up to 1,048,576 bytes each. Overflow, stream read failure, stdin failure, spawn failure and abnormal termination return sanitized `unknown_failure` details. Errors and results do not include the prompt, raw stderr or environment values.

A running step reads `getSignal()` from `orcell/runtime`. Pre-abort skips spawn. Mid-run abort sends `SIGTERM`, then `SIGKILL` after 2 seconds if needed, waits for close, and rethrows `signal.reason`.

Live Codex integration, live quota events and live cancel behaviour are unverified. Fixture tests prove process handling and result validation only.

## Example

```xml
<workflow>
  <input name="prompt"/>
  <input name="cwd"/>
  <step id="codex" src="./development/steps/codex.mjs">
    <input name="prompt"><![CDATA[input.prompt]]></input>
    <input name="cwd"><![CDATA[input.cwd]]></input>
  </step>
  <output><![CDATA[nodes.codex]]></output>
</workflow>
```
