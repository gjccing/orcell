# Orcell Architecture

Phase 1 review draft. The compiler produces executable JavaScript, while a shared runtime owns scheduling, isolation and lifecycle. The generated program does not embed a full Workflow Definition tree or implement its own execution engine.

## Terminology

| Term | Meaning |
| --- | --- |
| Workflow | A source-file-defined root flow. |
| Node | A static XML element or its compile-time representation. |
| Container | A static workflow or scope execution boundary. |
| Step | A static ordinary function execution unit. |
| Instance | A dynamic execution of a container with unique identity. |
| Context | Instance-owned data environment; not a global shared store. |
| Task | A uniquely identified, runtime-managed invocation of an executable node. |
| Execution | Execution of a node; an invocation of a step does not create a new container. |
| Scheduler | Controls the timing and order of registered child tasks. |
| Executor | Runs a step function (and awaits its result). |
| Resource | A runtime-tracked resource owned by a container instance. |
| Retention | Explicit mechanism that keeps an instance alive while needed. |
| Cancellation | The request to stop a task or instance, distinct from a failure. |
| Disposal | The release or cleanup of owned resources. |
| Runtime API | Controlled operations accessible by explicitly imported JavaScript modules. |
| Primitive | A basic runtime operation on which higher-level behavior may be composed. |
| Macro | Compile-time expansion from extended XML into supported core syntax and runtime operations. |

These are semantic concepts, not a mandatory class or file for each term.

## Compilation and execution boundaries

```text
Core XML
  -> parse and validate
  -> compile-time model
  -> generate executable JavaScript and function modules
  -> shared runtime: Context / Executor / Scheduler / Lifecycle
```

An AST or intermediate model may exist during compilation. It need not survive as a full tree at runtime. Runtime registries store only the executable children, callable functions, scheduling state, tasks, and data needed by that execution. Future macro expansion precedes core validation and code generation; it is not part of the MVP implementation.

`description` and `comment` are metadata. Validation and transformation expand `comment` wrappers with one shared rule, then apply the existing structural checks to the logical tree. A `comment` with `disabled="true"` keeps the full XML structure of its inner content in metadata, including attributes, nested elements, text, CDATA, XML comments, processing instructions and source locations, and omits that content from expansion, so it never enters the executable model, generated code, registries or runtime. Processing instructions inside Disabled Content skip syntax validation; processing instructions elsewhere and document-level `DOCTYPE` stay rejected. The compile-time model keeps metadata on a sidecar attached to the owning workflow, scope, step, input or output. Metadata is omitted when a node has none. Metadata does not enter the executable child list, child index paths, generated module filenames, registries, tasks, scheduling, lifecycle or runtime events.

### Generated program

The entry module contains executable orchestration, input/output evaluator functions, and registrations for direct child executables. It calls a shared runtime to execute them. Each scope registers its own direct children only when its instance is created. Within an instance, registration precedes default child execution, permitting a preceding step to control a later node.

Generated step functions remain separate from orchestration closures. Each step receives its prepared input object and returns a value/promise. The evaluator sees the applicable input/nodes data environment; a step function does not implicitly capture it. External modules resolve relative to the source XML, not the generated entry location.

Function modules may be split or grouped based on generated length without splitting a single function or merging independent module bindings. Logical module scope, import behavior, and evaluation semantics must be preserved. If safe grouping is unavailable, individual modules are the safe baseline. Each build writes an independent artifact directory so a generated entry can keep the fixed filename `workflow.gen.mjs` without overwriting a previous artifact or colliding with the native ESM cache. Workflow identity remains the original XML source path. Function module paths derive from the executable child index path: `[0]` maps to `nodes/0.mjs`, `[1, 0]` maps to `nodes/1/0.mjs`, `[1, 1]` maps to `nodes/1/1.mjs`, and `[2]` maps to `nodes/2.mjs`. Original node IDs remain metadata and are not used as filenames. A grouped module can use the first node's index path as its name (review default). Grouping thresholds and exact layouts are implementation details.

Inline and generated-entry imports resolve relative to the original XML file URL, not the artifact directory. A single shared Node.js `module.registerHooks()` resolve hook remaps resolution only when `parentURL` belongs to a registered generated module; it delegates to `nextResolve()` and does not install a custom load hook. External step modules keep their original location and native resolution. `import.meta.url` continues to report the generated module's actual file URL.

Illustrative layout, not a fixed ABI:

```text
artifact/
  workflow.gen.mjs
  nodes/
    0.mjs
    1/
      0.mjs
      1.mjs
    2.mjs
```

## Container and task model

A workflow is the independent root container; a scope is a child of its owning container. Each scope invocation creates a new isolated instance. Root and nested scopes share runtime mechanisms without requiring identical public behavior.

- A container owns its context, its direct child schedule, its managed tasks and its resources.
- Explicit step calls create a task/execution record, not another context.
- The task registry distinguishes source node identity from each invocation's task ID.
- Multiple instances of the same scope may execute concurrently; no state is shared by reference across container data boundaries.
- Default sequential execution awaits each child before advancing. An async function alone is not a non-blocking task.
- Direct child steps and scopes may be explicitly invoked repeatedly. Calls are limited to the caller's owning container's direct children; no arbitrary ancestor/sibling-container access.
- The pending default schedule can be changed by a step. Explicitly invoking a node does not implicitly remove its default execution. Removing a pending default invocation leaves its definition callable.
- Each explicit call has its own result, retrieved via its task ID. It does not overwrite the default result at `nodes.id`.

## Primitive operations

The following names illustrate the agreed capabilities, not a frozen package export or ABI.

| Operation | Semantics |
| --- | --- |
| invoke(target, arguments) | Start a managed task, return its unique transferable task ID without waiting. |
| wait(taskId) | Wait for the task and return its result; failure is not silently ignored. |
| cancel(taskId) | Request cancellation and wait for termination/cleanup when awaited. |
| unschedule(target) | Remove a pending default execution without deleting the registered executable. |
| retain(cleanup) | Explicitly record a resource that keeps its owner alive, with cleanup and a way to release it. |

Task IDs are data; promises and runtime objects are not passed between step contexts as data. A task remains runtime-managed even if not awaited. Runtime APIs resolve the correct owning instance and check access; late or invalid calls cannot mutate another instance. See the [public runtime](../src/runtime.ts) and [usage guide](../README.md) for current signatures and behavior.

Example of the intended composition:

```js
// Inside a step, using illustrative API names.
import { unschedule, invoke } from "orcell/runtime";
export default function () {
  unschedule("handler");
  return invoke("handler");
}
```

A later step can receive that task ID as input and wait for or cancel it. HTTP listeners, timers and other triggers are ordinary user modules composed from the same primitives, not runtime-specific protocols. A host starts a not-yet-running root workflow; a step cannot bootstrap itself before its workflow exists.

## Context and resource ownership

Only workflow and scope create container contexts. Step input/output and data passed into/out of scope invocations are isolated as described in the language specification. A step may access controlled Runtime API operations explicitly; it cannot directly change scheduler internals or another context. Runtime state and live resources are distinct from data transferred to functions.

Resources created by steps belong to the enclosing container. Register cleanup immediately after acquiring a resource; a subsequent sequential cleanup step is not reliable on failures or cancellation. Resources with explicit retention keep the owner alive until released or closing is requested. Non-retaining cleanup registration (if introduced) must not itself extend liveness.

A callback registered by a step may use a runtime capability bound to the originating instance after that step completes, provided its owner remains active. Requests to start work must be rejected once the owner is closing. The runtime must not rely on mutable process-global current-context state. Node-local async context propagation is a possible implementation, not a cross-worker communication protocol.

## Lifecycle and failure

Conceptual instance lifecycle:

```text
Created -> Running -> Closing -> Completed | Failed | Cancelled
```

Normal completion requires the default schedule to finish, all managed foreground/background work to finish, and all retention conditions to be released. Normal output is evaluated during successful completion before final resource disposal. Closing is distinct from the final terminal state. Long-lived resources must be releasable by explicit control or external cancellation; they cannot be cleaned up only after their own retained lifetime has spontaneously ended.

On failure or external cancellation, stop accepting new work, stop pending default work, propagate cancellation to active child tasks/instances, start required resource shutdown, and wait for child completion and disposal before publishing the terminal state. Coordinate ingress shutdown, child cancellation, and disposal so resources waiting on child work cannot form a circular wait. Resource cleanup is attempted even if setup or work fails. An intentionally cancelled task is distinct from a task that failed.

MVP failure policy is fail-fast. Any unhandled failure in a step, scope, input/output evaluator, or managed background task fails its owner, cancels other unfinished work, and propagates to the parent as a failed direct child. A background rejection cannot be lost merely because nobody called wait. No isolate mode, continue-on-error, fallback, or workflow-level retry/recovery in MVP. Future error-handling macros may require a further minimal primitive if existing semantics cannot express them.

JavaScript cancellation is cooperative in one process. A runtime must not claim that an arbitrary promise or CPU-bound function is forcibly terminated merely by sending a cancellation signal. Worker/process termination, cross-process transport, exact cleanup timeout/failure precedence, and durable execution are not part of the Phase 1 interface decisions.

## Original MVP delivery phases

This historical plan records the original MVP scope. See the [current roadmap](../development/roadmap.md) and [working instructions](../AGENTS.md) for subsequent work.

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
| 9 | Direct JavaScript generator and function modules. |
| 10 | Integrated MVP acceptance. |

The phase boundaries are planning commitments, not permission to pre-implement interfaces that have not been reviewed. Details left for their owning phase include exact task/error contracts and identifiers, release API, input sibling dependency rules, callback capability conveyance, cancellation/cleanup deadlines, runtime package/module signatures, expression compilation, file grouping limits and source mapping. Macro implementation, self-hosting, cross-language/distributed execution, persistence and Notebook UI are out of MVP scope.
