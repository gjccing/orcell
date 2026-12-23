# Orcell v0.0.0 architecture

## Scope

CLI commands: `orcell validate <path>`, `orcell build <path>`, `orcell exec <path> [arg...]`, `orcell alias <name> <path>`, `orcell run <name> [arg...]`, and `orcell status <log-file>`. `validate` checks XML, XSD, and semantic rules. `build` prepares, compiles, and generates a program, then prints only that program path. `exec` builds and executes a workflow file. Arguments after that file are available as `wf.arg` and `wf.args`. The workflow interprets them. The CLI does not define flags of its own. `alias` validates `<path>` and records `<name>` in `orcell.commands.json` in the current directory. The alias stores the workflow source, not a build product. A path inside that directory is stored relative to the file; a path outside it is stored absolute. `run` resolves `<name>` and executes the current recorded workflow through the same application API as `exec`. A name is one token: no `/`, no whitespace, and not `.` or `..`. `status` replays an execution log into a JSON snapshot and does not execute, rebuild, or start a worker.

The application API is `validateWorkflow`, `buildWorkflowFile`, `executeBuiltProgram`, `runWorkflow`, and `readRunStatus`. `runWorkflow` is build followed by execute. A build product records program identity, program path, prepared environment identity, artifact references, source map, and runtime ABI. It does not hold a runtime, worker, executor, or live context.

## Execution

```
CLI
  └─ Application API
     └─ XML Structure Validation (schemas/workflow.xsd)
     └─ XML Parser → Workflow (Environment Configuration + Root Container)
        └─ Semantic Validation (names, paths, nested containers, goto targets)
           └─ Executor config and output-schema validation
           └─ Resource Resolver → Resource Requirements
              └─ Environment Manager → Prepared Environment
                 └─ Workflow Builder → Build Result
                    └─ Code Generator → Generated JavaScript Program
                       └─ Runtime Library
                          ├─ Workflow Context (per run)
                          ├─ Container Execution Lifecycle (execution, instance, cancellation, cleanup)
                          ├─ Step Invocation (registry, retry, output validation, state commit)
                          ├─ ExpressionEvaluator (injected; current host is the Node adapter)
                          ├─ Worker Manager (one persistent local worker per run)
                          │  ├─ IPC: request id, artifact, snapshot, result, tagged output
                          │  └─ stdout/stderr: user output and errors
                          ├─ Code Executor (artifact invocation through the worker)
                          ├─ LLM Executor (subscription CLI, or Vercel AI Gateway)
                          └─ Execution Event Publisher
                             ├─ JSONL Event Sink: <cwd>/.workflow/<timestamp>-<id>.log
                             ├─ Run State Projector
                             └─ local subscribers
```

## Workflow Model

The core model is independent of XML, Node.js processes, and executor instances. A loaded `Workflow` holds two separate parts: `EnvironmentConfiguration` (`env`, `dependencies`, and the resolved language/runtime declaration) and a root `ContainerDefinition`. The root container is the workflow itself and has no scope name. XML `<scope>` maps to a nested container with the same identity, child-node, document-order, and path structure. Nested containers inherit the workflow environment; they do not declare their own `env` or `dependencies`. XML `<step>` maps to one `Step`: `executor` is `code` or `llm`, `content` is the code source or the prompt, executor configuration is a typed object, an optional output contract holds the JSON Schema, an optional retry policy holds extra attempts, and an optional timeout is the per-attempt deadline in milliseconds. `input`, `goto`, and `exit` stay separate node types. `<description>` is a non-executable node. Comment markers are stripped from execution content and are not mixed into `content`, expressions, or schemas. Container definitions hold only static structure. They do not hold runtime state.

`src/core/container.ts` walks containers and child nodes in document order. The same walk is used for nested lookup, input collection, artifact collection, and executor-contract checks. Path resolution stays in `src/runtime/path.ts`. Container definitions stay static. Runtime container execution, instances, cancellation, resource ownership, and cleanup live in `src/runtime/container-execution.ts` and `src/runtime/resources.ts`. Container output, isolated containers, triggers, concurrency, and container timeout are not implemented.

Named nodes keep the existing scope path and node name. A step inside nested scopes is `/outer/inner/cell`. Unnamed `goto`, `exit`, and `description` nodes use the enclosing scope path. Identity may include the XML line number. It does not use a random id or a new XML id attribute.

The parser preserves root and nested container hierarchy and document order. It does not flatten nested containers into a cell list. XML structure validation checks the XSD only. The parser then reads generic step attributes: `config` must be a JSON object, `output` must be JSON, and `retry` must be a positive integer, and `timeout` must be an integer from 1 through 2147483647. Semantic validation checks path-segment names, container relationships, and goto target resolution through `src/runtime/path.ts`. Executor validation then checks supported executor names, executor-specific config, and JSON Schema legality. That check does not create a worker, download resources, call a model, or prepare an environment. `schemas/workflow.xsd` remains the external language specification.

After the environment is prepared, the workflow builder compiles every code cell and every expression into artifacts. The code generator then turns the hierarchical model into a JavaScript program. That program owns control flow and calls the runtime library for each step. There is no runtime workflow interpreter.

## Runtime Library

`src/runtime` is the shared execution library for the generated JavaScript program. It owns workflow context, scope state, inputs, returns, path resolution, expression evaluation, step invocation, timeout, output validation, retry, container execution lifecycle, and run lifecycle. It does not parse XML, read a workflow file, or walk the workflow tree. A `ContainerExecution` is the run-time owner of one container definition visit. A `ContainerInstance` is one concrete execution of that visit. Definition path, run id, container execution id, instance id, node id, visit id, and attempt id stay distinct. A child execution is cancelled when its parent execution or parent instance is cancelled. Cancelling a child does not cancel its parent. A cancelled or closed parent instance cannot start a new child execution. Cleanup failure is retained, fails a previously successful instance or execution, and stops later sequential nodes. A successful outcome stays provisional until cleanup finishes. The terminal outcome is committed only after cleanup. Failure and timeout stay ahead of later cancellation. Cancellation received before that commit overrides provisional success. Cleanup failure overrides provisional success and does not replace failure, timeout, or cancellation. Original execution errors and cleanup failures are both retained. A determined terminal outcome is not overwritten by a later `close()`. An already completed child execution keeps its historical outcome. Concurrent `openRoot()` calls wait for the same initialization and do not observe a root without its instance. `finish()` waits for in-flight root initialization and then closes it. Each owned resource close callback runs at most once; early worker shutdown and normal cleanup share that promise. Each cleanup failure is recorded once by resource identity, not by message text. Each started instance publishes exactly one `container-instance-end` event, including a direct `close()`. One `ContainerLifecycle` belongs to one run: after it finishes, `openRoot()`, `sync()`, and `enter()` cannot start another execution, and a repeated `finish()` returns the same cleanup result.

The public surface is `Runtime`, `WorkflowContext`, `ExecutorRegistry`, `invokeStep`, `validateOutput`, path helpers, `interpolatePrompt`, the `ExpressionEvaluator` contract, and the local observability API: `subscribe`, `getRunSnapshot`, and `replayRunEvents`. A `Runtime` session holds the context, event publisher, registry, and expression evaluator. `invokeStep` resolves `step.executor`, starts a per-attempt deadline, passes cancellation through `AbortSignal`, runs the retry lifecycle, validates `step.output` when present, and only then commits state changes and records the return. A timeout is retryable. Run cancellation is not. A late result after timeout is discarded. `InvocationContext` carries workflow context, event publisher, scope, attempt, visit identity, timeout, abort signal, and the previous error. It does not carry a Node.js environment. Prompt interpolation evaluates `{{ }}` through `ExpressionEvaluator`. The runtime library does not provision a runtime, install dependencies, or import a language adapter.

## Builder and artifacts

`src/builder` walks the hierarchical container model, collects code cells and expressions, and asks a language-specific `ArtifactBuilder` to compile them. It does not parse XML, provision a runtime, install dependencies, schedule steps, call an LLM, execute a cell, or touch workflow context. Prompt `{{ }}` extraction lives in `src/runtime/expressions.ts` and is shared with interpolation. Expression values are still computed at runtime.

An `Artifact` records id, kind (`code` or `expression`), language, format, environment identity, relative entry point, content hash, and compiler identity. LLM steps keep prompt, config, output contract, retry policy, and timeout on the workflow model; they do not get a fake module. The contract is not limited to JavaScript: a later language can emit a script or binary.

Artifact identity hashes kind, source, language, compiler version, compiler options, build format version, and resolved environment identity. Cell name and scope are mapping keys, not cache keys. Artifacts live under the prepared environment so Node can still resolve `node_modules`. Unchanged cells reuse a valid cached artifact. A damaged or incomplete artifact is rebuilt. Concurrent builds take a per-artifact lock and publish with atomic writes.

`BuildResult` is serializable: environment identity, artifacts, code-node mapping, and expression mapping, including nested scopes and unnamed control nodes. It does not contain a process, executor, or runtime instance. Workflow structure remains the workflow model.

The artifact builder chooses the format, file extension, and whether the artifact is text or binary. The Node builder emits ESM and checks it with the workflow's Node binary through `node --check`. TypeScript keeps the existing transpile-only behavior before that check. A compile failure reports cell name, node identity, and source location, and the run stops before any cell executes. Executors look up built artifacts and do not compile. Lookup checks environment identity, artifact kind, and that the entry point stays inside the artifact root. A missing artifact is an error.

## Code generator

`src/generator` turns a validated workflow and a build result into an executable ESM program. It does not parse XML, install a runtime, install dependencies, compile cells, execute cells, call an LLM, or change workflow context. The current target is JavaScript. The program target is separate from the cell language, so a later Python, Go, or Rust cell can still be scheduled by a JavaScript program.

Goto targets and scope exits are resolved while the program is generated. The generated program uses a static program counter and `switch`. It calls `runtime.enterContainer`, `runtime.leaveContainer`, `runtime.invokeStep`, and `runtime.evaluate`. Description nodes produce no instructions. Empty containers still enter and leave. Input-first order, nested scopes, forward and backward goto, exit scope, exit all, and the last successful cell return stay as they are. A goto or exit that skips a leave instruction is reconciled by the runtime container stack. Re-entering a container creates a new execution and instance identity and does not reset state, input, return, or worker state.

`src/runtime/bootstrap.ts` creates the context, event publisher, executor registry, and runtime for one run. Callers can subscribe and obtain a run handle before the first event. `onReady` and every later initialization step run inside the same cleanup path. If `onReady` throws, bootstrap still removes abort listeners, closes the event publisher, and rethrows the original error. After the root execution opens, the root lifecycle owns the run `WorkerManager` and is the only closer of that manager. If initialization ends before that ownership transfer, bootstrap still closes the manager. Worker termination failure is retained and does not skip the run terminal event or publisher close. Bootstrap removes process and external abort listeners when the run ends. It writes one terminal run event after execution and worker cleanup. A committed root outcome is the run terminal authority: `succeeded` publishes `run-end`, `failed` and `timed-out` publish `run-error`, and `cancelled` publishes `run-cancelled`. A later cancellation cannot overwrite a committed success, failure, or timeout. Bootstrap falls back to the original error and cancellation signal only when no root outcome exists. It does not interpret a workflow. A generated program that names an incompatible runtime ABI, a missing environment, or a missing artifact fails with a clear error. Runtime does not rebuild, download, or reinstall.

Generated programs are cached at `.workflow/programs/<semantic-identity>/<local-binding>/workflow.mjs`. The semantic identity covers execution-relevant workflow content, artifact references, resolved environment identity, generator version, and runtime ABI version. It does not include a machine-absolute path. The local binding records the workflow source path, prepared environment location, runtime bootstrap location, source map, and artifact references. Cache reuse requires both identities to match, so two workflow files with the same content do not share the wrong local paths. Metadata and binding are computed without generating program source. A valid cache hit keeps the stored source and source map. Generated strings and comments are serialized so workflow text cannot break the program. An unchanged workflow reuses the environment, artifacts, and program. Changing one cell rebuilds that artifact and regenerates the program. A control-flow edit regenerates the program and leaves unrelated cell artifacts in place. A dependency change prepares a new environment and rebuilds incompatible artifacts. A runtime ABI change invalidates the program cache. An artifact that already passed content-hash and compatibility checks is reused without another `node --check`. `node workflow.mjs arg...` runs that program with the prepared environment and artifacts, without the CLI, the original XML, or another build.

## Workers

`src/workers` defines a language- and transport-neutral worker contract: `start`, `invoke`, and `close`. A request carries a request id, protocol version, artifact reference, invocation kind, context snapshot, and invocation identity. A response carries the same request id, the result, pending context changes, context operations, or a structured error. The worker does not know XML, the workflow model, goto, exit, retry, or output validation.

A run-scoped `WorkerManager` owns one worker session. It starts the worker on the first code or expression invocation, reuses it for later invocations in that run, and closes it when the run ends. A failed worker is terminated, its pending request is rejected, and its timers and listeners are removed before the manager drops that worker or starts a replacement. A pure LLM workflow with no expressions does not start a Node worker. Different runs never share a worker. One worker handles one invocation at a time. The manager does not retry a cell; retry stays in the runtime invocation lifecycle. Worker identity is a run-local id, not a process id.

The local Node worker is a persistent process started with the prepared environment's Node executable. Parent and worker talk over `child_process` IPC. stdout and stderr stay user-facing and are not used to parse results. Attributable output carries the request id of the invocation that produced it, including delayed output from that invocation. Output that cannot be tied to a request is recorded as worker-level output. Each invocation receives a fresh snapshot, builds a fresh `wf`, and returns pending changes. Only the runtime commits state. The same run may share the Node module cache. A later run starts a new process, so module cache and global state do not cross runs. Working directory is reset at each invocation boundary.

This persistent worker no longer gives each invocation its own process. Module-level state, global state, files, and external services are outside the workflow context transaction and are not rolled back.

A code step or expression stops after its attempt deadline, 120 seconds when a step omits `timeout`. Timeout, crash, IPC disconnect, or an invalid message fails the pending request and discards that worker. Timeout and run cancellation use different error types so retry can tell them apart. The next legal invocation starts a new worker. Close is idempotent and has a time limit, after which the process is killed.

## Executors

An executor implements `kind`, `validate`, and `execute`. `validate` checks executor-specific config and can run during `validate` without a worker or prepared environment. `execute` returns an invocation result: the data value plus any pending state changes. The code executor holds the prepared environment it needs. The LLM executor holds an `ExpressionEvaluator` for prompt interpolation. The composition root in `src/executors/defaults.ts` registers the code and LLM executors and the current Node expression evaluator. Adding a Python, Go, or Rust executor registers that executor and, if needed, another expression evaluator. The generated program keeps calling `runtime.invokeStep` and `runtime.evaluate`.

The code executor looks up a built artifact and invokes it through the run worker. It returns pending state changes and does not spawn a process itself. The LLM executor calls the model, records token usage, and converts JSON, a markdown fence, or JSON wrapped in prose into a data value. Schema validation is not LLM-specific and belongs to the runtime. Retry and timeout are part of step invocation. An executor reports a non-retryable failure with `ExecutorError`, including a missing API key or an unfinished login. A failed attempt does not commit state.

## Resources and environments

A run follows this order: load the workflow, resolve resource requirements, prepare one environment, build artifacts, generate the program, initialize the runtime, then execute that program. Resource resolution and environment materialization are separate. `validate` still performs only validation, including executor config and output schemas, and does not prepare an environment, build artifacts, or generate a program. `build` prepares, compiles, and generates without executing.

`src/resources/resolver.ts` reads the workflow `EnvironmentConfiguration` language, runtime version, and dependency declaration, selects a language adapter, and returns standardized `ResourceRequirements` plus a repeatable identity. It does not walk the container tree, download a runtime, install dependencies, compile a cell, or start a process.

`LanguageAdapter` is the language-specific contract: language support, runtime version resolution, dependency normalization, runtime provisioning, dependency install, lock reading, and environment validation. The Node adapter serves both JavaScript and TypeScript. A later Python, Go, or Rust adapter is registered in the adapter registry; the environment manager does not branch on language.

`src/resources/manager.ts` receives requirements, looks up the cache, asks the adapter to provision the runtime and install dependencies, validates the result, and returns a `PreparedEnvironment`. It does not parse XML, walk workflow steps, or run npm itself. One prepared environment is shared by every step in the run.

Two identities are kept apart:

- Resource requirements identity hashes the adapter, resolved runtime, platform, architecture, and normalized dependency declarations. JavaScript and TypeScript omit language from this identity so they share a Node environment.
- Resolved environment identity hashes the adapter, exact runtime version, platform, architecture, dependency-lock content hash, and install settings such as the package manager. Reuse recomputes that identity from the actual lock hash.

The Node adapter locks direct and transitive packages in `package-lock.json`. The adapter owns the lock filename and format; the environment manager stores, reuses, and verifies the lock content. The first install of a requirements identity runs `npm install` and stores that lock. Later installs of the same identity reuse the stored lock and run `npm ci`. An existing lock is never rewritten. A changed dependency declaration creates a new requirements identity. An environment with no dependencies skips npm. Ready records and stored locks are written atomically.

Cache layout under the current directory:

```text
.workflow/
├── environments/<requirements-identity>/
│   ├── .ready.json
│   ├── package.json
│   ├── package-lock.json
│   ├── node_modules/
│   └── artifacts/<artifact-id>.mjs
├── dependency-locks/<requirements-identity>/<adapter-lock-file>
├── programs/<semantic-identity>/<local-binding>/workflow.mjs
├── locks/<resource-name>/
├── staging/<requirements-identity>-<pid>-<nonce>/
└── runtimes/node/<version>/
```

A cross-process lock is an atomic `mkdir` of `.workflow/locks/<name>/` with an owner pid and token. Only one process prepares a given resource. Other processes wait and then reuse the published result. A stale lock is removed only while a reclaim lock is held and the owner is still dead. A stale reclaim lock is reported as an error instead of being restored over a live lock. Resources are built in a staging directory and published only after validation. An incomplete or damaged cache entry is not reused. A valid published environment is left in place while it is being reused. Node.js downloads use a private staging directory and still verify the official SHA-256 checksum before the runtime directory is published.

- `<workflow env dependencies>` selects the one environment for every code step and expression. `env` is `javascript` or `typescript`, optionally `language@major.minor.patch`. Omitted `env` means JavaScript on the Node running Orcell. `dependencies` is a JSON object of package names to versions, and omitted means none. A code step does not set these.
- Code and expression compilation happens in the builder and is cached by artifact identity. Changing one cell rebuilds that artifact and leaves the environment install untouched.
- Dependencies resolve through the environment-local `node_modules`; compiled artifacts live **inside** that environment so Node ESM resolution works.
- The environment is cached. One workflow run starts at most one Node worker, whose working directory is that environment. Code cells and expressions in that run share the worker and its module cache. A relative file path inside a cell is resolved there. `.workflow` itself is created in the directory where `orcell` was started.
- The version in `env` is the Node.js runtime for the workflow. The Node adapter requires `major.minor.patch`. The Node running Orcell is used when that version is omitted or names the same release; any other release is downloaded from nodejs.org into `.workflow/runtimes/node/<version>/` and used for the workflow and its `npm install`. The TypeScript compiler is fixed by the TypeScript loader.
- Each `{{ }}` in a prompt, and each `<goto>`, `<exit>`, and `<input>` expression, runs in that environment as one JavaScript or TypeScript expression. Prompt, goto, exit, and input expressions can read `wf` and cannot change state. An `<input>` expression may return any value. A prompt expression that returns undefined fails the run.

## Workflow Context

`wf.getState(path)`, `wf.setState(path, value)`, `wf.getReturn(path)`, `wf.getReturns(path)`, `wf.env(name)`, `wf.arg(index)`, `wf.args()`, `wf.input(name)`. `wf.arg(0)` is the first argument after the workflow filename on `orcell exec`, and the first argument after the alias name on `orcell run`. A missing index is undefined. A negative index or an index that is not an integer throws. `wf.args()` returns every argument in order. `wf.input(name)` reads the value of an `<input>`. `step`, `scope`, and `input` names are unique in the workflow, a missing input name is undefined, and a name is one path segment. `wf` is the root scope. State paths, return paths, and `<goto target>` are resolved by one path function. A leading `/` starts at `wf`, `./` is the current scope, and `../` walks toward `wf`. A step's return is `/cell` on the workflow, `/box/cell` inside a scope, and `/outer/inner/cell` when scopes are nested. `wf.getState("n")` reads the nearest key on the current scope or an ancestor. `./n`, `../n`, and `/n` read that scope's own key. `wf.setState` writes the current scope. A path into a child scope's state is rejected. `wf.getReturn` reads the latest visit of a step whose path resolves. `wf.getReturns` reads every visit of that step, in order. A step with no visit is undefined from `getReturn` and an empty list from `getReturns`. A code step exports `default function (wf)`.

- Each run starts with a fresh context.
- The worker receives a snapshot over IPC: the caller's scope path, each ancestor's own state, every cell return, the command-line arguments, and the `<input>` values recorded so far. Writes are committed to that cell's scope only on successful return. A later cell in the same scope can read those keys with `./key`. A nested cell can read them with `../key` or a bare key, which walks toward `wf`. The enclosing scope keeps its own values.
- `stdout` and `stderr` stream to the terminal. IPC carries the protocol messages.
- A code cell can access the entire invoking user's OS environment and files. Only run trusted workflows.

## Observability

Runtime, executors, and workers publish typed execution events. They do not write log lines themselves. A run-scoped `EventPublisher` assigns the envelope, sequence number, and timestamp, then dispatches each event to sinks and local subscribers. The current sinks are a JSONL event sink and a run state projector. The publisher does not schedule cells, retry, commit state, or control workers. A sink or subscriber failure is reported as an observability error and does not re-execute a cell.

Node identity is stable for one workflow revision. Named nodes use their path. Unnamed control nodes use structural position. Each entry into a node creates a visit id. Each attempt in that visit creates an attempt id. Each worker request creates a request id. Prompt expressions keep the LLM node, visit, attempt, and expression occurrence.

The generated program lists every executable node. At run start the projector records those nodes as `not-run`. Later updates use visit id and attempt id. A new visit starts without the previous visit's error or attempt state. Container execution and instance events use their own identities and are not treated as step visits or attempts. The projector derives run, node, and container status from events only. It returns a read-only snapshot. Replay reads a JSONL log, ignores a trailing incomplete line, checks schema version, run id, and sequence order, and rebuilds the same observability snapshot. A log without a terminal event stays `running`. That status is the last observation, not proof that a process is still alive. Replay does not execute the workflow or restore business context. Schema version `1` remains readable for logs that predate container lifecycle events.

The publisher does not keep an unbounded event history. Published events are frozen. A sink write, flush, or close failure is reported as an observability error and does not replace the workflow result.

```js
import { buildWorkflowFile, executeBuiltProgram } from "./dist/app.js";
import { replayRunEvents } from "./dist/events/index.js";

const product = await buildWorkflowFile("examples/hello.xml");
await executeBuiltProgram(product, [], {
  subscribe(event) {
    // live execution event
  },
  onReady(handle) {
    handle.subscribe((event) => {
      // subscription is available before the first event
    });
    const snapshot = handle.getRunSnapshot();
  },
});
const historical = await replayRunEvents(".workflow/<timestamp>-<id>.log");
```

## MVP limitations

- `<goto target>` evaluates its element text as one expression line. CDATA can hold `<`, and surrounding whitespace is removed. `target` is resolved by the same path function as `wf.getReturn`, from the scope that contains the `<goto>`. Validation rejects a target that does not resolve to a step. A truthy result continues at that step. A falsy result continues with the next element. A condition that returns undefined fails the run. A backward goto repeats until its condition becomes falsy. `<goto>` stays on the workflow. `<exit>` evaluates the same kind of line in the scope that contains it, and an undefined result fails the run the same way. `stop="scope"`, the default, skips the rest of that scope and continues after it. `stop="all"` ends the run. On the workflow, either value ends the run. The workflow and each scope run their own `<input>` steps first. One LLM attempt calls the model once. `retry` is an optional positive integer of extra attempts after a retryable executor error, an output schema failure, or a timeout; omitted means no retry. `retry="0"` fails validation. A missing API key, a signed-out CLI, a login that does not finish, or run cancellation stops that step on the current attempt.
- Only `env="javascript"` and `env="typescript"` are accepted, with an optional `@major.minor.patch` (no `js` or `ts` aliases). Python and multi-runtime support are not present.
- Workflow dependency install uses npm and needs access to the npm registry (unless packages are cached). Install scripts run with the invoking user's permissions.
- No TypeScript full type-check of cell source, no automatic transpilation of imported TS files.
- No cross-run persistent State, scheduling, parallelism, or sandbox. A failed run is not started over. A step attempt stops after `timeout` milliseconds, or after 120 seconds when `timeout` is omitted: the worker or CLI process is stopped, pending context changes are not committed, and a later invocation starts a new worker. Timeout can be retried. A successful retry does not end the container. Run cancellation cannot. Container timeout is not implemented.
- A CLI `SIGKILL` can still leave a detached process group. That remains technical debt.
- Each run has one run id. Execution events are a typed JSON Lines log. Each event has `schemaVersion`, `runId`, `type`, `sequence`, `timestamp`, and a payload. `timestamp` is set when the event is created. Each step writes `cell-start` and `cell-end`. Both include `scope`: `/` at the workflow, and `/outer/inner` inside nested scopes. `cell-end` includes `duration`, the elapsed milliseconds, and a terminal status. A visit is one entry into a node. A retry keeps that visit and starts a new attempt. Ctrl-C cancels the run, stops later cells, and does not commit the cancelled invocation. v0.1.0 freezes the XSD, `wf`, and the environment rules. v0.0.0 keeps that freeze and changes the CLI commands.
- No transactional rollback of file/DB/network side effects.
- `<description>` and comment markers are non-executable; `static` is planner metadata only. `<comment-start id>` and `<comment-end id>` may appear anywhere an element can, and inside text content. They are excluded from step content, schemas, and expression lines. They cannot be placed inside a start tag. `<scope name>` may contain `<step>`, `<description>`, `<input>`, `<exit>`, `<scope>`, and comment markers. Entering a scope runs its `<input>` steps first, in document order. The other steps still run in document order until a truthy `<exit>` ends that scope. State written in a scope stays in that scope.
- An LLM step calls Cursor Agent, Claude Code, or Codex when `config.model` is `cursor`, `claude`, or `codex` (optionally `cursor/name` and the same for the other two). Those steps leave `key`, `temperature`, `maxOutputTokens`, and `reasoningEffort` unused. The Cursor Agent workspace is the directory where `orcell` was started. If that CLI is not signed in, a terminal run starts its login and continues afterward. Any other `provider/model` calls Vercel AI Gateway. `key` names the environment variable for the API key; a `env:` prefix is removed, and an omitted `key` reads `AI_GATEWAY_API_KEY`. `temperature` is from 0 through 2. A step with `output` checks the return value against that JSON Schema. An LLM step with `output` accepts JSON in prose or a markdown fence before that check. A finished call writes a `usage` event with `attempt`, input, output, and total tokens, plus cached or reasoning tokens when the backend reports them.
- Local logs can contain Context values, cell output, and other sensitive business data. Do not commit `.workflow/`.
- Local relative JS/TS module imports from the original XML directory are not remapped in this MVP; package imports from the environment's `node_modules` work through standard Node resolution.
