# Orcell

Orcell compiles a core XML workflow into executable JavaScript and runs it on a shared runtime. Use the CLI or import the Node.js library.

## Requirements

- Node.js 22.15.0+
- pnpm

## Local setup

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## CLI

After building, run `npm link` once from the repository root to use `orcell` on your PATH. Alternatively, use `pnpm orcell` from this repository without a global link. Rebuild after pulling source changes.

```bash
orcell validate examples/sequential/workflow.xml
orcell build examples/sequential/workflow.xml
orcell exec examples/sequential/workflow.xml --input '{"number":4}'
# Inspect the newest local run. You can also pass the path printed by exec.
orcell status "$(ls -t .workflow/*.jsonl | head -n 1)"
```

| Command | Behavior |
| --- | --- |
| `validate <workflow.xml>` | Validate XML, structure and expressions in memory. The library exposes `validateWorkflow(path)`. External Step file existence, syntax, imports and default export types are checked at execution time. |
| `build <workflow.xml>` | Write a fresh artifact under `.workflow/` and print its absolute entry path. |
| `exec <workflow.xml> [args...]` | Build and execute. Supply strings in workflow input order, or pass a single `--input` JSON object for named and typed values. Omitted inputs use their declared defaults. |
| `status <log-file> [--run-id <id>]` | Replay a JSONL file and print the snapshot as JSON. Select a run when the file contains several. |

For example, `orcell exec examples/parallel/workflow.xml 2 3` supplies strings. Use `--input '{"left":2,"right":3}'` for numbers. Put `--` before positional strings that begin with a dash.

`exec` prints the result to stdout and the absolute JSONL path to stderr. Node console output remains visible and is recorded in the log. The optional `--include-values` flag also logs input and output snapshots. Treat logs as sensitive. Each execution leaves its artifact and log under the current working directory's `.workflow/`.

Exit codes are 0 for success, 1 for errors, 2 for invalid usage and 130 for cooperative cancellation. SIGINT and SIGTERM request cancellation and allow cleanup to finish.

## Core XML

A workflow uses five core execution tags:

- `workflow`
- `scope`
- `step`
- `input`
- `output`

It may also use two metadata tags that do not change execution:

- `description`
- `comment`

```xml
<!-- calculate.xml -->
<workflow>
  <input name="number"><![CDATA[10]]></input>

  <step id="prepare" src="./double.mjs">
    <input name="number"><![CDATA[input.number]]></input>
  </step>

  <output><![CDATA[nodes.prepare]]></output>
</workflow>
```

`step` requires a `src` module; inline Step code is not supported. The module receives the prepared input object:

```js
// double.mjs
export default input => input.number * 2;
```

`input` and `output` still accept JavaScript expressions. `comment` keeps its transparent wrapper and disabled-content behavior.

## Build and run

Build and run are separate. `buildWorkflow()` reads XML, validates it, and writes an executable artifact. `runWorkflow()` loads that artifact with Node.js native ESM and returns the workflow output.

```js
import { buildWorkflow, runWorkflow } from "orcell";

const artifact = await buildWorkflow("./calculate.xml", "./artifacts");
const output = await runWorkflow(artifact.entryPath, { number: 4 });
console.log(output); // 8
```

Each build writes a new artifact directory under the given output directory. The generated entry file is `workflow.gen.mjs`. Workflow identity remains the original XML source path.

You can move the complete artifact directory and pass the new entry path to `runWorkflow()`. Keep the shared Orcell runtime, external Step modules and dependencies at their original locations. Entry expressions resolve imports from the original XML directory; imports inside Step modules use native resolution. Multiple Steps referencing the same module share its native ESM module state.

Run only trusted workflows. Expressions and steps run as JavaScript with the host process’s permissions. Context cloning isolates data between containers and leaves process globals and cached ESM module state shared.

## Execution logs

Use `startWorkflow()` to monitor a run from the host. It returns a `RunHandle` immediately. Await `handle.result` for the workflow return value or failure.

```js
import { startWorkflow } from "orcell";

const handle = startWorkflow(artifact.entryPath, { number: 4 }, {
  captureConsole: true,
  historyLimit: 64,
});
const unsubscribe = handle.subscribe(event => {
  if (event.type === "task.failed") console.error(event.nodeId, event.error);
});
try {
  console.log(await handle.result);
} finally {
  unsubscribe();
  console.log(handle.runId, handle.logPath);
  console.table(handle.getRunSnapshot().nodes);
}
```

- Each handle automatically writes `.workflow/<timestamp>-<runId>.jsonl` under the working directory. Use `logDirectory` to change the auto-created directory, `logPath` for a specific file, or `logPath: false` for memory-only monitoring. An explicit path takes precedence. File errors go to `onLogError` or a warning.
- Pass an external `signal` or call `handle.abort(reason)` for cooperative cancellation. The combined signal is available as `handle.signal`. Subscriptions receive future events as independent copies. Subscriber promises do not delay completion.
- `historyLimit` applies independently to general events, console events, resource events, finished tasks and finished containers. Active records, outcome counts, the first failure per node and the terminal event survive eviction. Zero retains no finished history. This limit does not truncate JSONL files or change result retention for `wait()`.
- `nodes` counts starts, completions, failures and cancellations. A pending cancellation may have no start. A failing node retains `failedTaskId` and `firstError` even when another invocation is cancelled later.

### Configure logging without a handle

Rebuild older artifacts to enable the complete schema v2 event stream.

```js
await runWorkflow(artifact.entryPath, { number: 4 }, {
  logPath: "./events.jsonl",
  captureConsole: true,
  onEvent(event) {
    if (event.type === "stderr") console.error(event.taskId, event.text);
  },
  onLogError(error) {
    console.error("Logging failed", error);
  },
});
```

- Logging for `runWorkflow()` is off by default. Each run has a unique `runId`, increasing `sequence`, UTC `timestamp` and absolute `entryPath`. The host exports the TypeScript type `WorkflowEvent`.
- Workflow and task events use `started`, `completed`, `failed` and `cancelled` suffixes. Terminal events include elapsed milliseconds when execution started. A pending task can be cancelled before it starts.
- Match steps and scopes by `taskId`. Task events identify the owning container, node key, optional XML ID, node kind, scheduling mode and, when available, the parent task. Repeated calls to the same node get distinct task IDs.
- Set `includeValues: true` to receive `workflow.input` and `task.input` after binding and `output` on success. These are isolated snapshots. Failure messages may contain sensitive data even with values disabled. Console capture is independent of value capture.
- The host appends one JSON object per line and waits for file closure before settling. Create the parent directory first. Standard JSON conversions apply. If encoding throws (for example, cycles or BigInt), the line retains metadata with `valuesOmitted: true`.
- Subscribers run outside the task binding. Delivery starts in sequence order. The host does not await promises returned by `onEvent`. Logging errors go to `onLogError` or a Node warning and leave the workflow outcome unchanged.

### Node console output

Steps can use ordinary `console.log("order %s", input.id)`. With `captureConsole: true`, the host records an extra event and leaves terminal output intact. A shortened event looks like this.

```json
{"type":"stdout","level":"log","text":"order 42","nodeId":"charge","taskId":"…","runId":"…"}
```

`log`, `info` and `debug` map to `stdout`. `warn` and `error` map to `stderr`. A console error alone does not fail the task. Console text may include secrets. Capture uses Node console diagnostics within the task binding, including bound callbacks. Direct stream writes and subprocess output are outside this capture. Formatted text may differ from the terminal.

### Inspect a run

```js
import { EventPublisher, RunStateProjector, replayRunEvents } from "orcell/events";

const live = new RunStateProjector({ limit: 64 });
const publisher = new EventPublisher();
const unsubscribe = publisher.subscribe(event => live.apply(event));
await runWorkflow(artifact.entryPath, { number: 4 }, {
  eventSink: publisher,
  logPath: "./events.jsonl",
});
unsubscribe();
const { runId } = live.snapshot();
const replay = await replayRunEvents("./events.jsonl", { runId });
console.table(replay.nodes);
```

- `workflow.definition` includes the XML path, source positions, node catalog, Node version, PID and a SHA-256 identity of the compiled model. External module contents are outside this identity. Match by `nodeKey` across repeated invocations within the same definition.
- `context.node.committed` records a successful write to `nodes` for a named default task. Explicit and anonymous results do not write there. The task record exposes this as `committed`.
- `output.completed` records successful evaluation. `container.returned` records acceptance after cleanup. A container can evaluate output and still fail or be cancelled before returning. See `outputStatus` and `returned` in the container record.
- Container events record parent/child instance IDs and draining. Output events measure evaluation. Successful values appear on the task or workflow completion. Resource events track retention, release and cleanup failures by instance and resource ID.
- `eventSink` receives isolated snapshots in order. The host awaits writes and optional `flush()` and `close()` before settling. Sinks must settle independently of the workflow. Use `onEvent` for fire-and-forget callbacks.
- Live history defaults to 64 recent events while aggregate node counts persist. Replay keeps full history unless given a `limit`. Select a `runId` for multi-run files. Replay checks sequence order, tolerates a partial final write and reports `unknown` for a missing terminal event. It accepts v2 and the earlier unversioned rewrite format. The archived v1 engine uses a different schema.

## Runtime primitives

Steps import the seven public runtime primitives from `orcell/runtime`:

- `invoke`
- `wait`
- `cancel`
- `unschedule`
- `getSignal`
- `retain`
- `bindCallback`

## Examples

```bash
node examples/sequential/run.mjs
node examples/parallel/run.mjs
node examples/http-server/run.mjs
```

- `examples/sequential` runs input, sequential steps, expressions, and an external module.
- `examples/parallel` uses `invoke` / `wait` / `unschedule` to run isolated scope instances and assemble their results.
- `examples/http-server` starts a loopback `node:http` server, retains it for the workflow lifetime, and handles requests with managed tasks.

## Cancellation and cleanup

Pass an `AbortSignal` to `runWorkflow()` to request cancellation. Cancellation is cooperative. The runtime stops new work, cancels active tasks, and runs registered resource cleanup. A retained resource such as an HTTP server keeps the workflow alive until it is released or the workflow enters closing. Cleanup finishes before the workflow reaches a terminal state.

For long-lived workflows, released resources leave the active registry after cleanup. Completed tasks and their results remain available for repeated `wait(taskId)` calls for the lifetime of the container. Memory usage therefore grows with the number and size of retained task results.

## MVP limits

The MVP does not include:

- Macro
- Environment Management
- Dependency Management
- Distributed Execution
- Self-hosting
