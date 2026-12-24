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
- Phase 2.5 allows `<goto>` on workflow and nested scopes. A goto may target only a direct step of the current sequential container or an ancestor. Jumping out unwinds inner containers without evaluating their output.
- Generator version 9 and runtime ABI 8 reject older generated programs that still jump into a nested container or skip container unwinding.
- Phase 2.6 adds container `trigger` and `trigger-config`. Workflow defaults to `cli`. Nested containers default to `immediate`. Trigger providers emit serializable events. Build does not open a provider. Runtime opens a provider after the container instance starts and binds the first event to that instance.
- Generator version 10 and runtime ABI 9 reject older generated programs that do not start container triggers.
- Phase 2.7 adds container `runs`, `lifetime`, and `timeout`. A scheduler starts at most one instance at a time, consumes one run when an instance starts, and treats lifetime expiry as a normal drain. Instance timeout is a timeout failure and is distinct from lifetime.
- Generator version 11 and runtime ABI 10 reject older generated programs that do not schedule container instances.
- Phase 2.8 adds a bounded Worker Manager. Sequential workflows still reuse workers. Default capacity is one worker. Each worker runs one active attempt. Invocation responses are correlated by request id. The manager does not retry a delivered step.
- Phase 2.9 adds container `mode="sequential|parallel"` and parallel `join="all|race"`. Direct children of a parallel container run as branches with independent generated functions, context snapshots, and cancellation. Join-all merges distinct state keys in XML order and rejects conflicts. Join-race commits only the first successful branch. Goto and direct exit cannot cross a parallel boundary. Worker capacity stays independent of branch count.
- Generator version 13 and runtime ABI 12 reject older generated programs that do not emit parallel branch functions.
- Phase 2.10 adds container `concurrency`. One activation may run multiple instances up to that bound. Mode still controls execution inside one instance. Runs still count admitted instances. Successful output is the highest committed instance index. A final instance failure cancels sibling instances. Goto cannot leave an activation whose concurrency is greater than 1.
- Generator version 14 and runtime ABI 13 reject older generated programs that do not schedule concurrent instances.
- Each worker invocation runs in a fresh execution environment. The Worker Manager still owns capacity, assignment, queue, cancellation, and recovery. A reusable worker process supervises one active invocation at a time and creates a new environment for that invocation, including retries. Invocation-local module state, globals, timers, and listeners do not carry into the next invocation. The host remains the only authority that commits workflow context.
- Worker protocol 4 uses structured IPC so `undefined` and reserved JSON keys survive the host and worker boundary. Strict JSON rejects non-JSON values. Runtime results may keep `undefined` where the existing contract allows it. The host validates mutations before commit.
- Sandboxing and cross-run persistence are deferred. Invocation isolation is not a sandbox for untrusted code.
- A CLI `SIGKILL` can still leave a detached process group. That remains technical debt.
