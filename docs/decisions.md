# Architectural decisions

These decisions are not fully recoverable from a single source file.

- v0.1.0 froze the XSD, `wf` contract, and environment rules. Do not change those contracts without an explicit versioned decision.
- The generated JavaScript program owns control flow. The runtime does not interpret a workflow tree.
- The generated program target is independent of the cell language, so a later cell language can still be scheduled by JavaScript.
- v0.0.0 is Node.js only. Do not add Docker or other language runtimes without a new decision.
- Phase 2.3 extends the frozen XSD with container `<output>`. That element is a container return expression. `<step output>` remains a JSON Schema.
- A generated program evaluates a declared container output at container completion, before cleanup. Nested container returns use the container path. Root output becomes the workflow result.
- Generator version 7 and runtime ABI 6 reject older generated programs that do not emit the container output contract.
- Phase 2.4 adds nested `isolated="true|false"`. An isolated container evaluates inputs in the parent context, runs its body in a private Workflow Context, and exports only a successfully committed output.
- Generator version 8 and runtime ABI 7 reject older generated programs that do not emit isolated container entry, seal, and export.
- Triggers, concurrency, container timeout, sandboxing, and cross-run persistence are deferred.
- A CLI `SIGKILL` can still leave a detached process group. That remains technical debt.
