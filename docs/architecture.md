# Orcell Architecture

The compiler produces executable JavaScript, while a shared runtime owns scheduling, isolation and lifecycle. The generated program does not embed a full Workflow Definition tree or implement its own execution engine.

## Terminology

| Term | Meaning |
| --- | --- |
| Workflow | A source-file-defined flow, executable as a root or through an external scope. |
| Node | A static XML element or its compile-time representation. |
| Container | A static workflow or scope execution boundary. |
| Step | A static ordinary function execution unit. |
| Instance | A dynamic execution of a container with unique identity. |
| Context | Instance-owned data environment; not a global shared store. |
| Task | A uniquely identified, runtime-managed invocation of an executable node. |
| Execution | Execution of a node in its owning container. |
| Scheduler | Controls the timing and order of registered child tasks. |
| Executor | Runs a step function (and awaits its result). |
| Resource | A runtime-tracked resource owned by a container instance. |
| Retention | Explicit mechanism that keeps an instance alive while needed. |
| Cancellation | The request to stop a task or instance, distinct from a failure. |
| Disposal | The release or cleanup of owned resources. |
| Runtime API | Controlled operations accessible by explicitly imported JavaScript modules. |
| Primitive | A basic runtime operation on which higher-level behavior may be composed. |
| Extension | A compiler directive or transformer that lowers extended XML to Core. |

These are semantic concepts, not a mandatory class or file for each term.

## Internal workflows (Phase 14.5)

The package builds in two stages. TypeScript produces the language, kernel,
steps and adapters. Then `scripts/bootstrap.mjs` uses the same source steps,
dependency walk and JavaScript generator to emit the package's own XML as
relative ESM entries in `dist`. The seed only needs local JS and XML. It runs
at package build time, never on install or at command startup. Each logical
source has at most one root and one child module. Their calling conventions
differ. Node caches the code by URL. No user state is cached with it.

The CLI and library load package entries through `kernel/bootstrap.ts`. The
generated entries use the normal kernel without a trace. Only execution of
a user artifact owns a user monitor. Internal failures propagate directly.

| Source | Ownership |
| --- | --- |
| language/ | Syntax, metadata, static checks, model and expression grammar. |
| kernel/ | Cloning, binding, evaluation, execution, scheduling, resources, cancellation, loader hooks and event production. No XML dependency. |
| compiler/load.xml | Read and parse source, expand extensions and slots, validate Core structure, then transform. Source commands and recursive loads share this frontend. |
| compiler/build.xml, emit.xml | Load a model or accept an already loaded model, compile, then publish one artifact. The writer owns partial-directory rollback. |
| compiler/validate.xml, compile.xml, generate.xml | Resolve the graph and generate each definition including schema bindings and optional resource checks. Only the emit path writes files. |
| cli/{validate,build,exec,status}.xml | Route command data, choose outputs and compose compiler and replay workflows. Exec checks arguments before emission. |
| observability/replay.xml | Project one stream, check selection and choose the terminal or incomplete status. The stream and incremental projector stay in one step to bound history. |
| index.ts, runtime.ts, events.ts, generated-runtime.ts, workflow-run.ts, cli.ts, module-resolution.ts | Package and generated-program interfaces, live run ownership, process streams/signals, host delegation and XML-relative resolution. |

The dependency step loads, prepares, generates and optionally verifies each
new child in depth-first order. It resolves the root schema bindings with
the same invocation-local canonical cache before handing root code generation
and resource checks to the workflow. The cache does not cross a step boundary.
The Core model and compiler call-site data travel as V8 bytes to avoid repeated
deep walks and preserve references between call sites and their data. Replay projects events it has decoded and owns in one streaming
step. It carries the resulting snapshot as an immutable Blob and decodes it
once at the CLI or library boundary to preserve aliases and undefined values.
The public live projector still copies ingested events and returned snapshots.
The internal encodings are produced and decoded within one process.

Live RunHandles, direct ESM entry functions, streams, subscriptions and
AbortSignals stay with their native owners. Input capture must happen before
the public start call returns. Direct entries already have a callable during
ESM evaluation and must avoid reimporting themselves. Event sequences,
backpressure and resource cleanup remain kernel operations.

## Compilation and execution boundaries

```text
Workflow XML
  -> parse, expand extensions and compose slots
  -> validate and construct the Core model
  -> generate executable JavaScript referencing external step modules
  -> shared runtime: Context / Executor / Scheduler / Lifecycle
```

An AST or intermediate model may exist during compilation. It need not survive as a full tree at runtime. Runtime registries store only the executable children, callable functions, scheduling state, tasks, and data needed by that execution. Expansion is a Compiler responsibility. The Kernel sees the ordinary generated program and its existing runtime calls.

`description` and `comment` are metadata. Validation and transformation expand `comment` wrappers with one shared rule, then apply the existing structural checks to the logical tree. A `comment` with `disabled="true"` keeps the full XML structure of its inner content in metadata, including attributes, nested elements, text, CDATA, XML comments, processing instructions and source locations, and omits that content from expansion, so it never enters the executable model, generated code, registries or runtime. Processing instructions inside Disabled Content skip syntax validation; processing instructions elsewhere and document-level `DOCTYPE` stay rejected. The compile-time model keeps metadata on a sidecar attached to the owning workflow, scope, step, input or output. Metadata is omitted when a node has none. Metadata does not enter the executable child list, child index paths, external module references, registries, tasks, scheduling, lifecycle or runtime events.

### Extension foundation

The source frontend resolves root imports into a document-local registry.
The shared expansion engine applies attribute and tag transformers to
individual immutable XML subtrees. XML aliases emit external scope
calls. The Compiler expands caller syntax before carrying its fills to a
template. It keeps those fills in a side table keyed by Core call site, separate
from the executable model. Each template instance inserts its supplied XML
and then passes the result through the same language validator and transform.

Dependencies retain a logical path for resolution and a canonical path for
cycle detection. Compilation reuse also keys on the filling content and its
origins. When compilation would load another variant, a template-owned
call with fills is checked against active reference sites by canonical source,
lexical position and canonical target. Calls transplanted from caller slots
consume the caller's finite tree, even when nested calls share a template
and source position. The check covers compiler graph traversal. Host code
executed by a JavaScript transformer must itself return.
Distinct fills can produce different child definitions for one
template path. The ordinary child workflow calling convention still owns
argument transfer, Context isolation, resource lifetime and tracing.

Registrations, module descriptors and transformations run outside the
compiler task's runtime binding. They use the host's native ESM resolution
and have its process permissions. The compiler calls synchronous transformers
on immutable inputs, validates their returned trees and detects expansion
cycles. Disabled content never reaches the loader or transformers.

### Generated program

The entry module contains executable orchestration, input/output evaluator functions, and registrations for direct child executables. It calls a shared runtime to execute them. Each scope registers its own direct children only when its instance is created. Within an instance, registration precedes default child execution, permitting a preceding step to control a later node.

External step functions remain separate from orchestration closures. Each step receives its prepared input object and returns a value/promise. The evaluator sees the applicable input/nodes data environment; a step function does not implicitly capture it. External modules resolve relative to the source XML, not the generated entry location.

The Node.js host supplies module formats, dependencies, startup flags, environment and any loaders or TypeScript tooling. Orcell passes resolution and loading through Node’s hooks. It neither reads project configuration or `.env` nor chooses a runner based on file extensions. Native TypeScript support is limited to the executing Node version and flags.

Each build writes an independent artifact directory with one `workflow.gen.mjs` entry. Validation and build follow enabled XML references recursively, using canonical paths for cycle detection and logical absolute source paths for compilation reuse, definition identity and host resolution. Each distinct child variant compiles to a sibling JavaScript module. Relative static imports link them before each module registers its original XML location for host resolution. Generated helper modules register the source XML of inserted evaluators and Step loaders, so native imports can use different logical parents within one definition. Only the entry supports direct CLI startup. External Step modules stay in place. Resource validation covers every reachable definition. Executable child index paths still identify nodes regardless of the source filename, and original node IDs remain metadata. External modules follow native ESM import and caching semantics, including shared module state when reused. Workflow identity remains the original XML source path.

The CLI resolves `orcell/runtime` from the original XML location and enters that installation’s compiled CLI in the same process. With no installation it uses its own compiler and runtime. Generated entries reference the compiler’s runtime directly. A Node.js `module.registerHooks()` hook redirects generated expression imports to the XML location. During a running task, a missing bare `orcell/runtime` falls back to its owner, and a conflicting runtime URL fails explicitly. Unrelated library importers retain native resolution. Generated entries check the calling library’s runtime identity before starting. No context is shared across package copies.

```text
artifact/
  workflow.gen.mjs
  child-0.gen.mjs            (when referenced)
  child-0-origin-0.gen.mjs   (when a child contains nodes from another XML source)
```

### Compiled data contracts

The compiler resolves each enabled schema relative to its declaring XML's logical
path and prepares it once per canonical schema file per build. Ajv 8 checks the 2020-12
meta-schema and emits standalone modules. Equal source digests share an artifact
module, including across child definitions. Validators run synchronously and
inspect only the bound value. A schema-free program never loads the Ajv compiler.
The generated modules resolve any Ajv runtime helpers from the compiler installation.

For an entry with contracted inputs, the artifact includes a small input-label
index. The host reads it before its first synchronous copy of caller arguments
so structured cloning cannot erase a non-JSON prototype or field before the
binding diagnoses it. Explicit invocations use labels on the registered node.
A failed capture is reported when that binding is reached, after argument preflight.

## Container and task model

The entry workflow owns the root container. Every scope or referenced workflow invocation creates a fresh container with the same lifecycle implementation. An external scope forwards its task signal and awaits the entire child lifecycle, including background work and resource cleanup. Child execution and cleanup failures propagate through the calling task. The child starts with the caller's runtime binding cleared. Each child task receives its own owner's binding.

- A container owns its context, its direct child schedule, its managed tasks and its resources.
- Each step creates a task. Module steps execute in the existing container.
- The task registry distinguishes source node identity from each invocation's task ID.
- Multiple instances of the same scope may execute concurrently; no state is shared by reference across container data boundaries.
- Default sequential execution awaits each child before advancing. An async function alone is not a non-blocking task.
- Direct child steps and scopes may be explicitly invoked repeatedly. Calls are limited to the caller's owning container's direct children; no arbitrary ancestor/sibling-container access.
- The pending default schedule can be changed by a step. Explicitly invoking a node does not implicitly remove its default execution. Removing a pending default invocation leaves its definition callable.
- Each explicit call has its own result, retrieved via its task ID. It does not overwrite the default result at `nodes.id`.

## Primitive operations

Module steps import these operations from `orcell/runtime`.

| Operation | Semantics |
| --- | --- |
| invoke(target, supplied?, options?) | Start a managed task and return its unique ID. The optional failure policy is `"fail-fast"` (default) or `"isolated"`. |
| wait(taskId) | Wait for the task and return its result; failure is not silently ignored. |
| settle(taskId) | Read the recorded terminal outcome. The three variants carry a copied result, the original failure or the cancellation reason. |
| releaseTask(taskId) | Synchronously forget a terminal task in the current container. |
| cancel(taskId, reason?) | Request cancellation and wait for the task to terminate. A scope task also drains its child container. |
| unschedule(target) | Remove a pending default execution without deleting the registered executable. |
| retain(cleanup) | Register a resource that keeps its owner running until release or shutdown. |
| defer(cleanup) | Register owner cleanup without keeping the owner running. Both registration functions return an idempotent asynchronous release handle. |
| getSignal() | Read the current task's cooperative cancellation signal. |
| bindCallback(fn) | Capture the current runtime binding for a host callback. |

Task IDs are data; promises and runtime objects are not passed between step contexts as data. A task remains runtime-managed even if not awaited. Runtime APIs resolve the correct owning instance and check access; late or invalid calls cannot mutate another instance. Both wait and settle can be repeated during running or closing. Each successful read has its own result copy. The recorded status is authoritative even when a module throws a CancellationError. Cancellation after settlement leaves that outcome intact.

A step can start a managed handler with its own task ID.

```js
import { unschedule, invoke } from "orcell/runtime";
export default function () {
  unschedule("handler");
  return invoke("handler");
}
```

A later step can receive that task ID as input and wait for or cancel it. HTTP listeners, timers and other triggers are ordinary user modules composed from the same primitives, not runtime-specific protocols. A host starts a not-yet-running root workflow; a step cannot bootstrap itself before its workflow exists.

## Context and resource ownership

Only workflow and scope create container contexts. Step input/output and data passed into/out of scope invocations are isolated as described in the language specification. A step may access controlled Runtime API operations explicitly; it cannot directly change scheduler internals or another context. Runtime state and live resources are distinct from data transferred to functions.

Resources created by steps belong to the enclosing container. Register cleanup immediately after acquiring a resource; a subsequent sequential cleanup step is not reliable on failures or cancellation. Resources with explicit retention keep the owner alive until released or closing is requested. A deferred cleanup runs during final disposal, or earlier if its release handle is called. Both registrations use the same resource records, binding, concurrent disposal and once-only cleanup. The owner awaits disposal before publishing its terminal outcome. Release resolves to `{ status: "released" }` or `{ status: "failed", error }`. A cleanup failure participates in owner shutdown even when a caller observes the release outcome. Execution failure takes precedence over cleanup failure, which takes precedence over cancellation. Cleanup that requires ordering should perform those operations in one callback.

A callback registered by a step may use a runtime capability bound to the originating instance after that step completes, provided its owner remains active. Requests to start work must be rejected once the owner is closing. The runtime must not rely on mutable process-global current-context state. Node-local async context propagation is a possible implementation, not a cross-worker communication protocol.

## Lifecycle and failure

Conceptual instance lifecycle:

```text
Created -> Running -> Closing -> Completed | Failed | Cancelled
```

Normal completion requires the default schedule to finish, all managed foreground/background work to finish, and all retention conditions to be released. Normal output is evaluated during successful completion before final resource disposal. Closing is distinct from the final terminal state. Long-lived resources must be releasable by explicit control or external cancellation; they cannot be cleaned up only after their own retained lifetime has spontaneously ended.

On failure or external cancellation, stop accepting new work, stop pending default work, propagate cancellation to active child tasks/instances, start required resource shutdown, and wait for child completion and disposal before publishing the terminal state. Coordinate ingress shutdown, child cancellation, and disposal so resources waiting on child work cannot form a circular wait. Resource cleanup is attempted even if setup or work fails. An intentionally cancelled task is distinct from a task that failed.

Default schedule and ordinary invocation failures immediately fail the owner, including unattended background failures. For an explicit invocation, `{ failure: "isolated" }` keeps a failed outcome local to that task. The caller can handle the original error, choose a fallback, or rethrow. External cancellation still reaches active tasks, and failure still closes the failing child container.

A module step shares its owner's context and resource lifetime. To bound an attempt's work and cleanup, invoke a scope with isolation. Its task settles after the child has drained and disposed its resources. Each subsequent invocation creates a fresh instance. A timeout policy can cancel its scope with a distinct deadline reason, then distinguish that cancellation from ordinary failure or host shutdown using settle. The caller owns the timer, attempt limit, and release of the task ID.

JavaScript cancellation is cooperative in one process. A runtime must not claim that an arbitrary promise or CPU-bound function is forcibly terminated merely by sending a cancellation signal. Worker/process termination, cross-process transport, exact cleanup timeout/failure precedence, and durable execution are not part of the Phase 1 interface decisions.

### External event ownership

A setup step can remove a handler from the default schedule with `unschedule`,
bind an external callback with `bindCallback`, and `retain` its cleanup before
returning. The resource registry keeps the owner running after setup completes.
The callback restores the original task binding. While its owner is running it
can `invoke` a fresh handler, `wait` for the isolated result and `releaseTask`
in a finally block. Each workflow handler creates a child context and task registry.
The setup task's `getSignal` identifies that task. Long-lived host listeners
must use the retained cleanup for container shutdown.

Closing stops invocation admission before cancelling outstanding work and
disposing resources. `cancel` requests cancellation of a specific owned task
and waits for settlement. Handlers observe their own signal. The container
waits for cooperative task completion and registered asynchronous cleanup.
A host callback is outside the managed task list, so the host owns any pending
I/O and promise handling around invocation. Unreleased terminal outcomes remain
available for repeated waits until owner termination.

The host defines request parsing, responses, timer intervals, scheduling and
file-event filtering. The core supplies binding, task identity, cancellation,
result release and lifecycle events. A future macro could express the repeated
setup, dispatch and release sequence using these operations.

## Current host and observability contracts

These are implementation constraints for development, not user-facing reference guides. Public signatures and regression tests remain in `src/` and `tests/`.

- Build and run are separate. Each build creates a fresh artifact containing `workflow.gen.mjs`. Importing the entry registers its source location without starting the workflow. Direct Node execution passes the already defined function and declared input names to the CLI execution path. The shared run implementation can call that function directly, avoiding a circular import of the evaluating entry. Moving the artifact directory is supported while the shared runtime, external modules and dependencies remain at their original locations.
- CLI `validate` checks XML, structure and expressions without executing Step modules. Optional `validate <workflow.xml> --resources` or `validateWorkflow(path, { resources: true })` resolves enabled Step references from the XML under host ESM conditions. Built-ins must exist and file targets must be readable regular files. Other loader URLs are reported as unverifiable. Extension modules are imported for compilation. Resource verification does not import business Step modules or check their syntax, dependencies or exports. Files may change before execution. `exec` builds and runs; positional inputs are strings and named `--input` arguments are JSON. `status` replays JSONL. Current exit codes: success 0, error 1, invalid usage 2, cooperative cancellation 130. SIGINT/SIGTERM request cooperative cancellation. CLI `exec` reserves stdout for a single JSON result line, including quoted strings. Standard console methods, including compiler extension diagnostics, and the log path go to stderr. Direct stream writes and subprocesses remain the caller’s responsibility. A failed run writes no result. Only a cancelled terminal event maps to 130. Output delivery failures after completion report `ORCELL_OUTPUT_ERROR` on stderr and exit 1 without changing the workflow outcome.
- The host executes trusted JavaScript with process permissions. Context isolation is not sandboxing; process globals and native ESM module state are shared.
- `startWorkflow()` returns a `RunHandle` immediately and logs to `.workflow/` by default. `runWorkflow()` does not log by default. Explicit `logPath` takes precedence over `logDirectory`; `logPath: false` disables file logs. The host waits for file closure and reports logging errors separately from the workflow outcome.
- Events use schema v2, unique run IDs, increasing sequences and UTC timestamps. Task IDs distinguish repeated invocations; node keys identify static nodes. `workflow.definition` includes source positions and `definitionIdentity`, the SHA-256 of the JSON compiled model including source path and, when present, its local schema references and source digests. Expanded definitions also include the identities of their linked children, and callers include the identities of expanded child variants. Ordinary compositions retain their definition-local identity. Legacy `programIdentity` remains an alias for the root definition. One root definition event catalogs all reachable nodes with their source path, location and owning definition identity. Root keys retain their index paths. Child keys prefix local paths with the owning definition identity. Each XML call site records its `src`, child source path and child definition identity. Repeated calls to the same definition share static nodes. A child container links its instance and definition to the parent instance and calling task, using the root trace, sequence and sink. Only the root attaches its lifecycle and emits workflow-level events. Module steps record their `src` and effective `export` (defaulting to `default`). Replay preserves missing export names in older logs. Compare each executed Step’s terminal task `stepIdentity` separately. It hashes the direct module source returned by the Node load hook (SHA-256), retaining the digest across ESM cache hits. A preloaded or opaque module may report `unavailable`. Node 22/23 and Node 24 through 24.3 with startup preload or loader flags skips the source observer because synchronous hooks can reject the empty CommonJS source returned by asynchronous loaders. No Step identity is promised before a load attempt or for older artifacts/logs. These identifiers exclude transitive imports, other loader transformations, environment, inputs and runtime versions. Equality cannot prove complete program equivalence.
- After a referenced workflow binds its supplied inputs and defaults, schema v2 can emit `container.input` with the child's `instanceId` and effective input. The calling task's `task.input` contains the prepared external scope arguments. The projector attaches effective input to the container record. With JSONL enabled, the live container record and replay use the same persisted input or `inputOmitted` reason. Older logs leave these optional fields absent.
- Value snapshots are opt-in (`includeValues`). Runtime values and live events retain structured-clone types. CLI results and JSONL accept JSON trees of null, booleans, strings, finite numbers except negative zero, dense arrays and plain records. A non-JSON member (including undefined, BigInt, Map, Set, Date, cycles and aliases) omits the whole affected value. A completed CLI run still exits 0 and returns `{"$orcell":"omitted","reason":"…"}`. Data with an own top-level `$orcell` key is escaped as `{"$orcell":"value","value":…}`. JSONL keeps event metadata, `valuesOmitted: true` and `omissionReason`, and reports the encoding error. Replay preserves these markers and projects task `inputOmitted` or `outputOmitted`. Older logs cannot recover lost types. Console capture is independent, preserves terminal output and uses Node console diagnostics within the task binding (including bound callbacks), not direct streams or subprocess output. Log data and errors can contain secrets.
- Event snapshots are isolated from execution and subscriptions start delivery in order outside the task binding. Subscriber promises do not block execution; `eventSink` writes, flush and close are awaited. Sinks must settle independently of the workflow. When JSONL signals backpressure or serial sink writes accumulate, producers can pause before starting managed tasks and after resource cleanup. Cancellation and draining wake paused producers. Delivery stays ordered and terminal flush waits for pending writes. This is cooperative flow control. Synchronous bursts, concurrent producers, individual large values and promises owned by subscribers have no fixed memory bound. A sink that never settles can prevent progress or final flush.
- `context.node.committed` identifies successful publication of a named default task; explicit and anonymous results do not write `nodes`. `output.completed` is evaluation success, while `container.returned` is acceptance after cleanup. Track parent/child container IDs, resource disposal and first failure separately from later cancellations.
- Live history defaults to 64 recent records per history category and preserves active records, aggregate counts, first failures and terminal outcome independently of eviction. `historyLimit: 0` retains no finished history. Replay defaults to full history, supports a selected run and optional limit, checks sequence order, tolerates an incomplete final line, and reports unknown for missing terminal events. Replay supports v2 and earlier unversioned rewrite events, not archived v1 engine events.
- Both cleanup registrations emit the resource lifecycle events. A deferred registration records `keepsAlive: false` on `resource.retained`. Earlier logs and retaining registrations omit the flag.
- Released resources leave the active registry after cleanup. The registry strongly owns active tasks. On settlement it retains identity and outcome for repeated `wait(taskId)` and idempotent `cancel`, with weak references to the task and signal. This releases execution closures and listeners when other references disappear. While running or closing, the owner can call `releaseTask(taskId: string): void` on a terminal task other than the current task. Active and current tasks are rejected. The record is deleted without a tombstone. Subsequent wait, settle, cancel and release report an unknown task, as for foreign IDs. Existing waits, returned copies, Context publications, recorded failures and events are unaffected. Unreleased outcomes grow with task count and result size independently of event history limits. Public task management ends at owner termination.

## Delivery phases

Only the current phase may be implemented; subsequent phases need separate instructions and human acceptance.

| Phase | Deliverable |
| --- | --- |
| 0 | Minimal TypeScript project skeleton (accepted). |
| 1 | Core specification, architecture, and design principles; documentation only. |
| 2 | XML parsing and structure validation. |
| 3 | Compile-time core model. |
| 4 | Container instances and context. |
| 5 | Step executor. |
| 6 | Managed tasks and scheduler. |
| 7 | Lifecycle, cancellation and resources. |
| 8 | Runtime primitive API. |
| 9 | Direct JavaScript generator and external function module references. |
| 10 | Integrated MVP acceptance. |

The phase boundaries are planning commitments, not permission to pre-implement interfaces that have not been reviewed. Details left for their owning phase include exact task/error contracts and identifiers, release API, input sibling dependency rules, callback capability conveyance, cancellation/cleanup deadlines, runtime package/module signatures, expression compilation, file grouping limits and source mapping. Self-hosting, cross-language/distributed execution, persistence and Notebook UI are out of MVP scope.

## Development checks

`pnpm check:architecture` checks static layer imports and re-exports, the
Kernel's XML parser and CLI dependencies, the five core tags, and package XML
references. It checks package-local targets, Workflow cycles and Step value
exports without executing Step modules. The Kernel's generated entry loader
and the compiler's emitted direct-entry CLI fallback are runtime composition
points, outside the literal module import graph. The Compiler may consume
Kernel bindings and the host module-resolution adapter.

The command compares package exports and packaging fields, reachable emitted
declarations, runtime dependency metadata and the lockfile with the approved
Phase 15.1 baseline. It prints the diff and reports physical TypeScript and XML
source lines under `src/`. Declaration and lockfile changes are review signals,
including changes to declarations referenced by public entries and dev-only
lockfile changes. Use `--base <ref>` to compare against another approved
baseline. Existing regression tests own lifecycle, isolation, cancellation
and event semantics. The static check does not follow computed imports or
interpret generated JavaScript strings.

### Phase 15.2 capability audit at 7172a72

| Capability | Baseline evidence and consequence |
| --- | --- |
| Failure propagation and isolation | Catching an explicit task's rejection observes the original error, but the registry has already closed owner admission. A fresh attempt in that owner needs an opt-in failure policy at task creation. |
| Terminal outcome and cancellation | Both a module failure and a cancelled task can reject with the very same CancellationError object. Only the kernel's existing TaskOutcome discriminant distinguishes them. cancel already requests cooperative termination and waits for settlement. |
| Resource ownership and cleanup | A module's retain belongs to its container. With an idle schedule and one retained cleanup the container stays running until explicit release. Registering cleanup for automatic normal disposal needs an independent liveness choice. |
| Container finalization | Scope creates fresh context, drains tasks and awaits disposal on every exit. Scope invocation can bound each attempt once its failure can be isolated at the caller. |
| Invocation and results | unschedule, invoke, wait, cancel and releaseTask already support conditional, concurrent and repeated calls, explicit result collection and deletion. Host promises select a race winner. |

The first three observations are executable in `tests/kernel-capabilities.test.mjs`.
The scheduler, failure-propagation and runtime-control suites cover the existing
drain, cancellation, ownership and publication rules.
