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

The artifact is executable JavaScript for the current Orcell runtime. It is not a portable standalone bundled package: it keeps references to the original XML location for module resolution and to the shared Orcell runtime.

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

## MVP limits

The MVP does not include:

- Macro
- Environment Management
- Dependency Management
- CLI
- Distributed Execution
- Self-hosting
