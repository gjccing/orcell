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
