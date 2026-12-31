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
