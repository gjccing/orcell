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
cursor-agent --print --output-format text --workspace <cwd>
```

- `--print` is the verified non-interactive mode. It still has write and shell tools.
- `--output-format text` is the verified plain-text format. `json` and `stream-json` also exist; this adapter uses text.
- `--workspace` is the verified project directory option. The child `cwd` is the same absolute path.
- Workspace Trust is not bypassed. The adapter does not pass `--trust`, `--force` or `--yolo`. An untrusted workspace is left for the Cursor CLI to reject.
- The prompt is written to stdin and stdin is closed. Local CLI source reads stdin only when no prompt argument is present and stdin is not a TTY, then trims the result. Stdin keeps the prompt out of the process argument list. A prompt passed on argv would be visible to other local processes.
- No workflow input can add flags. There is no retry.

Success returns a cloneable `{ text, exitCode: 0 }`. `text` is captured stdout.

## Step input

Default export accepts one object:

- `prompt`: nonblank string
- `cwd`: absolute path of an existing project directory

Invalid input is rejected before spawn. Process handles, streams, signals and credentials stay outside workflow data.

## Permissions and authentication

A live run needs a previously authenticated Cursor Agent CLI (`cursor-agent login` or `CURSOR_API_KEY`). This phase does not install tools or change credentials.

`--print` can edit files and run commands under the CLI's normal approval rules. The caller must use a workspace the local CLI already trusts, or complete trust through the CLI itself.

Invoking the real CLI from an existing Cursor/Grok agent session can start a nested agent. This environment has `CURSOR_AGENT` set. Tests use a local fixture only.

## Output limits

Stdout and stderr are drained and captured up to 1,048,576 bytes each. Overflow fails the step with an explicit limit error. A stream read failure also fails the step and does not return partial output as success. Stdin write failures, including asynchronous `EPIPE`, fail the step after the child is stopped and reaped. Errors do not include the prompt, raw stderr or environment values. Stderr is drained and discarded.

## Cancellation

A running step reads `getSignal()` from `orcell/runtime`. Pre-abort skips spawn. Mid-run abort sends `SIGTERM`, then `SIGKILL` after 2 seconds if needed, waits for close, and rethrows `signal.reason`. Cancellation keeps that identity even if stdin or output streams also fail while the child is stopping.

Limitations: cancellation stops the direct child. Nested tool processes depend on the CLI's own cleanup. Live cancel behaviour is unverified.

## Example

`src` is resolved from the XML file:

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
