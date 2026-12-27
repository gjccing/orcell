# Orcell

Orcell compiles a core XML workflow into executable JavaScript and runs it on a shared runtime. The MVP is a local Node.js library for building and executing workflows.

## Requirements

- Node.js 22.15.0+
- pnpm

## Commands

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

## Core XML

A workflow uses five tags only:

- `workflow`
- `scope`
- `step`
- `input`
- `output`

```xml
<!-- calculate.xml -->
<workflow>
  <input name="number"><![CDATA[10]]></input>

  <step id="prepare">
    <input name="number"><![CDATA[input.number]]></input>
    <![CDATA[
      export default function (input) {
        return input.number * 2;
      }
    ]]>
  </step>

  <output><![CDATA[nodes.prepare]]></output>
</workflow>
```

## Build and run

Build and run are separate. `buildWorkflow()` reads XML, validates it, and writes an executable artifact. `runWorkflow()` loads that artifact with Node.js native ESM and returns the workflow output.

```js
import { buildWorkflow, runWorkflow } from "orcell";

const artifact = await buildWorkflow("./calculate.xml", "./artifacts");
const output = await runWorkflow(artifact.entryPath, { number: 4 });
console.log(output); // 8
```

Each build writes a new artifact directory under the given output directory. The generated entry file is `workflow.gen.mjs`. Workflow identity remains the original XML source path.

You can move the complete artifact directory and pass the new entry path to `runWorkflow()`. Keep the shared Orcell runtime and external dependencies at their original locations. Inline modules and entry expressions resolve imports from the original XML directory.

Run only trusted workflows. Expressions and steps run as JavaScript with the host process’s permissions. Context cloning isolates data between containers and leaves process globals and cached ESM module state shared.

## Execution logs

Pass either or both options to the host. Rebuild older artifacts to enable task events.

```js
await runWorkflow(artifact.entryPath, { number: 4 }, {
  logPath: "./events.jsonl",
  onEvent(event) {
    console.log(event.runId, event.sequence, event.type, event.nodeId);
  },
  onLogError(error) {
    console.error("Logging failed", error);
  },
});
```

- Logging is off by default. Each run has a unique `runId`, increasing `sequence`, UTC `timestamp` and absolute `entryPath`. The host exports the TypeScript type `WorkflowEvent`.
- Workflow and task events use `started`, `completed`, `failed` and `cancelled` suffixes. Terminal events include elapsed milliseconds when execution started. A pending task can be cancelled before it starts.
- Match steps and scopes by `taskId`. Task events identify the owning container, node key, optional XML ID, node kind, scheduling mode and, when available, the parent task. Repeated calls to the same node get distinct task IDs.
- Set `includeValues: true` to receive `workflow.input` and `task.input` after binding and `output` on success. These are isolated snapshots. Failure messages may contain sensitive data even with values disabled. Step console output stays on stdout/stderr.
- The host appends one JSON object per line and waits for file closure before settling. Create the parent directory first. Standard JSON conversions apply. If encoding throws (for example, cycles or BigInt), the line retains metadata with `valuesOmitted: true`.
- Subscribers run outside the task binding. Delivery starts in sequence order. The host does not await promises returned by subscribers. Logging errors go to `onLogError` or a Node warning and leave the workflow outcome unchanged.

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
- CLI
- Distributed Execution
- Self-hosting
