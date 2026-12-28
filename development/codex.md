# Codex adapter

Local development adapter for one Codex CLI planner or reviewer invocation. It is an ordinary JavaScript step. It does not change Orcell language, runtime, package exports or CLI commands.

## Verified executable

Checked on this machine without launching a model:

| Item | Value |
| --- | --- |
| Command | `codex` |
| Version | `codex-cli 0.163.0` |
| Resolved path | `~/.nvm/versions/node/v24.3.0/bin/codex` |
| Native binary | `@openai/codex-darwin-x64` `codex-cli 0.163.0` |

`codex --help`, `codex exec --help` and the official non-interactive documentation were used. No model turn was started.

## Invocation contract

The step spawns a fixed argument vector with `shell: false`:

```text
codex exec - --sandbox read-only -c approval_policy=never --output-schema <schema> --json --color never -C <cwd> --ephemeral
```

- `codex exec` is the verified non-interactive command.
- `-` reads the prompt from stdin. Help also states that an omitted prompt is read from stdin. Stdin keeps the prompt out of the process argument list.
- `--sandbox read-only` is a verified exec flag. Official docs state that `codex exec` defaults to a read-only sandbox.
- `codex exec` rejects `--ask-for-approval` (`unexpected argument`, exit 2). Official configuration docs say `approval_policy = never` is for non-interactive runs. The adapter sets that policy through the verified `-c` override.
- `--output-schema <FILE>` is the verified structured-output flag. Official docs say the final response conforms to the schema.
- `--json` makes stdout a JSONL event stream. Official docs list `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*` and `error`.
- `-C` sets the working root. `--ephemeral` avoids persisting session files. `--color never` is a verified exec flag.
- `codex exec review` exists, but this installed version does not accept `--sandbox` on that subcommand. The adapter uses `codex exec` for both roles so the read-only sandbox and output schema stay explicit.
- No workflow input can add flags. There is no retry and no provider switch.

The adapter writes a temporary schema file, supplies the caller prompt unchanged between markers, and for reviewer also includes `git diff base candidate`.

## Step input

Default export accepts one object:

- `role`: `planner` or `reviewer`
- `phase`: nonblank string
- `prompt`: nonblank string
- `cwd`: absolute path of an existing project directory
- `baseSha` and `candidateSha`: required 40-character SHAs for reviewer

Invalid input is rejected before spawn.

## Structured result

Success:

```json
{ "ok": true, "role": "planner", "phase": "10.5.7", "output": { } }
```

Planner `output.status` is `ready` or `decision_request`. Reviewer `output.verdict` is `PASS`, `CHANGES_REQUESTED` or `BLOCKED`. The adapter checks role, phase and SHAs against the request.

Failure:

```json
{
  "ok": false,
  "role": "reviewer",
  "phase": "10.5.7",
  "failure": {
    "kind": "unknown_failure",
    "retryAt": null,
    "detail": "invalid_structured_output"
  }
}
```

`failure.kind` is `quota_exhausted`, `rate_limited`, `network_error` or `unknown_failure`. Plain text, empty stdout, exit code 0 with an unusable body, illegal verdicts and phase/SHA mismatches are failures, never PASS.

Cancellation still throws the runtime cancellation reason.

## Recovery contract

The installed Codex binary contains error codes including `usage_limit_exceeded`, `session_budget_exceeded`, `rate_limit_exceeded`, `http_connection_failed`, `response_stream_connection_failed` and `response_stream_disconnected`. Official `codex exec --json` docs name `error` and `turn.failed` events but do not publish the live field layout. Classification therefore uses only structured `code` fields on those events. A generic nonzero exit is `unknown_failure`. Reset or retry time is kept only when a structured `retryAt`, `retry_after` or `reset_at` value is present; otherwise it stays unknown.

The current Cursor CLI help exposes no quota, rate-limit or reset-time contract. The Cursor adapter still throws generic process errors and needs a later compatible structured-failure change. This phase does not modify that adapter.

Timers, checkpoints and restart belong to 10.5.9.

## Output limits and cancellation

Stdout and stderr are drained and captured up to 1,048,576 bytes each. Overflow, stream read failure, stdin failure, spawn failure and abnormal termination return sanitized `unknown_failure` details. Errors and results do not include the prompt, raw stderr or environment values.

A running step reads `getSignal()` from `orcell/runtime`. Pre-abort skips spawn. Mid-run abort sends `SIGTERM`, then `SIGKILL` after 2 seconds if needed, waits for close, and rethrows `signal.reason`.

Live Codex integration, live quota events and live cancel behaviour are unverified. Fixture tests prove process handling and result validation only.

## Example

```xml
<workflow>
  <input name="role"/>
  <input name="phase"/>
  <input name="prompt"/>
  <input name="cwd"/>
  <step id="codex" src="./development/steps/codex.mjs">
    <input name="role"><![CDATA[input.role]]></input>
    <input name="phase"><![CDATA[input.phase]]></input>
    <input name="prompt"><![CDATA[input.prompt]]></input>
    <input name="cwd"><![CDATA[input.cwd]]></input>
  </step>
  <output><![CDATA[nodes.codex]]></output>
</workflow>
```
