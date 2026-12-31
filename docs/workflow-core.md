# Workflow core audit (14.5)

Phase 14 at 729cffb on Node 24.3.0, pnpm 10.18.2 passed frozen install,
typecheck, build and all 849 tests. All 36 src modules total 6,108 lines.
Run `node --expose-gc scripts/measure-core.mjs` after build. It times fresh
CLI processes and in-process operations on examples/sequential. Execution
reuses one entry. Replay reads one completed log. Each heap interval adds
500 validation, execution and replay cycles, then requests GC.

## Baseline ownership and extraction decisions

| Original module(s) | Responsibility and decision |
| --- | --- |
| core-model, metadata, structure-validate, xml-parse, model-transform | Language. Share grammar, comment expansion, locations and expression rules. Expose parsing, checking and transformation as separate operations. |
| expression-generator, function-module-generator, workflow-generator, schema-compiler | Compiler steps. Separate expression syntax from code emission. Keep AST traversal, hashing, Ajv preparation and JS generation native. |
| workflow-source | Orchestration. Share source reading, parsing, checking and transformation across roots and children. Expose dependency resolution, schema preparation, generation and optional resource checks. Keep graph traversal and alias detection together. |
| workflow-artifact | Orchestration plus step. Separate compilation from transactional filesystem writes and rollback. |
| cli | Adapter and orchestration. Share compiler work, bind arguments before writing, execute via signal/stream owner, delegate status to replay. |
| events | Public API, projection algorithm and replay orchestration. Keep the stream, ordered decoder and projector bounded by one native lifetime. |
| index, runtime, generated-runtime, workflow-run | Facades and run ownership. Preserve synchronous input capture, live handles, cancellation, trace delivery and runtime identity. |
| module-resolution, json-value, runtime/{function-loader,step-executor,expression-evaluator,data-contract,input-output,context} | Kernel loading, evaluation and isolation. Host hooks must keep the original importer. |
| runtime/{container-instance,container-lifecycle,cancellation,resource-registry,runtime-binding} | Kernel lifecycle, cleanup and live bindings. |
| runtime/{node-registry,sequential-scheduler,task,task-registry,console-events,observability} | Kernel scheduling and ordered emission. Never feed internal runs to a user sink. |

The pre-build seed must call shared language and generation operations directly.
Only compiled package-relative entries are needed at runtime. Compiler, CLI
and replay should exchange ordinary data through generated bindings. No
step may look up a caller's mutable compilation or run state by ID.

First baseline sample (ms, MiB) in the order emitted by the script

```
{"node":"v24.3.0","--help":188.997,"validate":166.259,"firstValidate":21.342,"validation":0.942,"build":1.745,"execution":0.18,"replay":0.696,"heap":[9.56,9.75,9.72,8.8],"peakMiB":96.36}
```

## Macro discovery after extraction (14.5.9)

Counts are static occurrences in 11 hand-written XML files under src, excluding
generated copies and recursive invocations. The 24 steps contain 50 input
bindings. Candidates overlap and their counts should not be added.

| Repeated need | Observations | Expected expansion in the current language |
| --- | --- | --- |
| Forward same-name arguments | 27 of 50. `sourcePath` 6 across cli/{validate,build,exec} and compiler/{load,validate,build}. `resources` 5 across cli/validate and compiler/{validate,compile,generate}. `runId` 3 across cli/status and observability/replay. `definition` and `outputDirectory` twice each, 9 other names once. | One explicit `<input name="sourcePath">input.sourcePath</input>` per requested name, in declaration order. |
| Bind a prior result to a differently named input | `workflow` from `nodes.model` 3 times in cli/exec and compiler/{build,validate}. | `<input name="workflow">nodes.model</input>` on the receiving step. |
| Reuse a group of arguments | Both validateStructure and transform in compiler/load receive the same 2 mappings. | In each step expand to `<input name="document">nodes.document</input>` followed by `<input name="path">nodes.source.path</input>`. |
| Call a shared source loader | 3 references to compiler/load in cli/exec and compiler/{build,validate}. | A step named model with XML src relative to its caller and one sourcePath forwarding input. |
| Supply command output location | cli/build and cli/exec use the same literal twice in total. | `<input name="outputDirectory">".workflow"</input>` on the build or emit call. |
| Compose loading and artifact emission | 2 paths in compiler/build and cli/exec. Only the former is adjacent. | Call load, retain the existing parseInputs step in exec, then call emit with the model and the caller's output directory. |

The other repeated references are compiler/emit (2 above) and compiler/compile
(2 in compiler/emit and compiler/validate, with different inputs). Each of
compiler/build, compiler/validate, compiler/generate and observability/replay
has one XML caller. No identical adjacent ordered pair repeats. Of the 13
adjacent pairs, each occurs once.

There is one nullish fallback in observability/replay for incomplete logs.
Resource checking is optional in compiler/generate via the generated module
plan. There are zero repeated conditional blocks, zero parallel blocks, zero
explicit error handlers and zero explicit resource lifecycle blocks in XML.
The rollback in artifact writing, stream disposal during replay and CLI signal
cleanup each have a different native owner. No expansion is proposed for them.
