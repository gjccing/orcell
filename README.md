# Orcell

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

## Usage

A workflow is an XML file. `buildWorkflow()` compiles it into an executable JavaScript artifact. `runWorkflow()` loads that artifact with Node.js native ESM and returns the workflow output.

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

```js
import { buildWorkflow, runWorkflow } from "orcell";

const artifact = await buildWorkflow("./calculate.xml", "./artifacts");
const output = await runWorkflow(artifact.entryPath, { number: 4 });
console.log(output); // 8
```

Each build writes a new artifact directory under the given output directory. The generated entry file is `workflow.gen.mjs`. Workflow identity remains the original XML source path.

The artifact is executable JavaScript for the current Orcell runtime. It is not a portable standalone bundled package: it keeps references to the original XML location for module resolution and to the shared Orcell runtime.

Runtime primitives such as `invoke`, `wait`, and `retain` are imported from `orcell/runtime`.
