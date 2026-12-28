# Cursor adapter

Local development adapter for one Cursor Agent CLI invocation. It is an ordinary JavaScript step. It does not change Orcell language, runtime, package exports or CLI commands.

## Verified executable

Checked on this machine without launching a model:

| Item | Value |
| --- | --- |
| Command | `cursor-agent` (`agent` is the same program) |
| Version | `2026.12.01-2cce722` |
| Resolved path | `~/.local/bin/cursor-agent` |
| Do not use | `cursor` editor launcher / `~/.local/bin/cursor` shim |

`cursor-agent --help` documents non-interactive use. Empty `--print` with closed stdin exits `1` with `Error: No prompt provided for print mode` and does not start a model turn.

## Invocation contract

The step spawns a fixed argument vector with `shell: false`:

```text
cursor-agent --print --output-format json --workspace <cwd> [--model <model>] [--resume <sessionId>]
```

- `--print` is the verified non-interactive mode. It still has write and shell tools.
- `--output-format json` is the verified structured format. Local CLI source writes one success object with `type: "result"`, `subtype: "success"`, `is_error: false`, `result` and `session_id`.
- `--workspace` is the verified project directory option. The child `cwd` is the same absolute path.
- `--model` is a verified flag and is passed only when the caller supplies `model`.
- `--resume [chatId]` is a verified flag. The adapter passes `--resume <sessionId>` only when the caller supplies `sessionId`. A local probe showed the CLI requires that chat ID to be a UUID. A non-UUID resume request is rejected before spawn.
- Workspace Trust is not bypassed. The adapter does not pass `--trust`, `--force` or `--yolo`.
- The prompt is written to stdin and stdin is closed. When a schema is supplied, the adapter appends that schema to the prompt and later parses `result` as JSON.
- No workflow input can add flags. There is no retry.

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

`prompt` and `cwd` are required. Invalid input is rejected before spawn. An illegal or unsupported schema is rejected before spawn. Each invocation compiles the caller schema in a fresh Ajv instance so `$id` values cannot leak across calls. A resume `sessionId` must be a UUID and must not start with `-`. A returned `session_id` must also be a UUID.

## Structured result

Success:

```json
{ "ok": true, "text": "...", "output": {}, "sessionId": "..." }
```

`text` is the JSON `result` string. If a schema is supplied, `output` is the validated JSON value. Otherwise `output` is that text. `sessionId` is the verified UUID `session_id` or `null`. On resume success, the returned session id must match the requested id. A mismatch is a structured failure and does not start a new session or rerun the agent.

Failure:

```json
{
  "ok": false,
  "failure": {
    "kind": "unknown_failure",
    "detail": "nonzero_exit",
    "retryAt": null
  },
  "sessionId": null
}
```

The current Cursor CLI help exposes no quota, rate-limit or reset-time contract. Recoverable process failures therefore use `unknown_failure` with a sanitized detail. Schema validation uses Ajv with no type coercion, default filling or unknown-field removal. A schema or response failure does not rerun the agent.

Cancellation still throws the runtime cancellation reason.

## Record capture for 10.5.9

This phase does not persist run records. The adapter result currently exposes the final text, validated output and session id. It does not return the complete raw JSON stdout, so an external caller cannot recover the full original response from the step result.

A later 10.5.9 controller will need an explicit capture path for:

- the complete prompt written to stdin, including any appended schema
- the raw JSON stdout
- `sessionId` from the JSON `session_id` field
- the caller `model`, or the CLI default when `model` is omitted

Full prompt and response persistence belongs to 10.5.9.

## Permissions and authentication

A live run needs a previously authenticated Cursor Agent CLI (`cursor-agent login` or `CURSOR_API_KEY`). This phase does not install tools or change credentials.

`--print` can edit files and run commands under the CLI's normal approval rules. The caller must use a workspace the local CLI already trusts, or complete trust through the CLI itself.

## Output limits and cancellation

Stdout and stderr are drained and captured up to 1,048,576 bytes each. Overflow, stream read failure, stdin failure, spawn failure and abnormal termination return sanitized `unknown_failure` details. Errors and results do not include the prompt, raw stderr or environment values.

A running step reads `getSignal()` from `orcell/runtime`. Pre-abort skips spawn. Mid-run abort sends `SIGTERM`, then `SIGKILL` after 2 seconds if needed, waits for close, and rethrows `signal.reason`. Cancellation keeps that identity even if stdin or output streams also fail while the child is stopping.

Limitations: cancellation stops the direct child. Nested tool processes depend on the CLI's own cleanup. Live cancel behaviour is unverified.

## Example

```xml
<workflow>
  <input name="prompt"/>
  <input name="cwd"/>
  <step id="cursor" src="./development/steps/cursor.mjs">
    <input name="prompt"><![CDATA[input.prompt]]></input>
    <input name="cwd"><![CDATA[input.cwd]]></input>
  </step>
  <output><![CDATA[nodes.cursor]]></output>
</workflow>
```

Fixture tests prove process handling only. Live Cursor integration is unverified.
