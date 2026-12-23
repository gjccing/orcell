# Orcell development guidance

## Intent

Orcell is a step-based XML workflow engine, not a visual editor. Each workflow is a sequence of isolated steps. A step names an executor: currently `code` or `llm`. Version 0.0.0 exposes `orcell validate <file>`, `orcell build <file>`, `orcell exec <file> [arg...]`, `orcell alias <name> <file>`, `orcell run <name> [arg...]`, and `orcell status <log-file>`. The project package manager is pnpm.

## Non-negotiable behavior

- `validate` checks XML, XSD, semantic rules, executor config, and output schemas. It does not download, install, build, prepare an environment, start a worker, call a model, or execute. `build` validates, prepares, compiles, and generates a program; stdout is only the absolute `workflow.mjs` path. `exec` builds and then executes. `alias <name> <file>` validates `<file>` and records `name` in `orcell.commands.json` in the current directory. The alias points at the workflow source. A path inside that directory is stored relative to the file; a path outside it is stored absolute. `run <name> [arg...]` resolves `name` from that file and executes the current recorded workflow with those arguments unchanged. `orcell run <name> [arg...]` is `orcell exec <recorded workflow> [arg...]`. A name is one token: no `/`, no whitespace, and not `.` or `..`. `status <log-file>` replays that log into a JSON snapshot and does not execute or rebuild. A log without a terminal event is the last observed state.
- A run owns a distinct Workflow Context. Code cells interact through `wf.getState`, `wf.setState`, `wf.getReturn`, `wf.getReturns`, `wf.env`, `wf.arg`, `wf.args`, `wf.input`. `wf.arg(index)` reads one command-line argument after the workflow filename. Index 0 is the first, and a missing index is undefined. A negative index or an index that is not an integer throws. `wf.args()` returns every argument. `wf.input(name)` reads an `<input>` value. A missing name is undefined. `wf` is the root scope. State and return paths use `/`: a leading `/` starts at `wf`, `./` is the current scope, and `../` walks toward `wf`. A cell inside `<scope>` is addressed as `/scope/cell`, and a cell inside nested scopes as `/outer/inner/cell`. `wf.setState` writes the current scope. `wf.getState("key")` reads the nearest key on the current scope or an ancestor. An explicit path reads that scope's own key. A parent scope cannot read a child scope's state. `wf.getReturn` reads the latest visit of a cell whose path resolves. `wf.getReturns` reads every visit of that cell, in order. A cell with no visit is undefined from `getReturn` and an empty list from `getReturns`.
- The workflow and each scope run their own `<input>` steps first, in document order. The other steps then run in document order. A `<goto>` on the workflow continues at a step when its condition is truthy, and a falsy condition continues with the next step. A backward `<goto>` repeats until its condition is falsy. A `<goto>`, `<exit>`, or prompt expression that returns undefined fails the run. `<workflow env dependencies>` selects one environment for every code step and expression. `env` is `javascript` or `typescript`, optionally `language@major.minor.patch`. A code step does not set those. One workflow run uses one persistent Node worker whose working directory is that environment; the environment is reused when the Node.js version, platform, architecture, and dependency specs match exactly. Code steps and expressions in the same run share that worker. A step attempt stops after `timeout` milliseconds, or after 120 seconds when `timeout` is omitted. Timeout is retryable. Run cancellation is not. The worker is killed on timeout or cancellation, and pending context changes are not committed. A later invocation starts a new worker. A code step exports `default function (wf)`. Persistent workers do not isolate module-level or global state between invocations in the same run.
- `stdout` and `stderr` remain user-facing streams. Function return and pending state changes travel separately over worker IPC. `exec` and `run` then write the last cell return: a string as text, any other value as JSON.
- Run logs are typed JSON Lines execution events. Each event has `schemaVersion`, `runId`, `type`, `sequence`, `timestamp`, and a payload. Each step's `cell-start` and `cell-end` include `scope` (`/` or `/outer/inner`). `cell-end` includes `duration` in milliseconds and a terminal status. Local logs can contain sensitive business data.
- Failed, timed-out, or output-invalid attempts must not commit pending Context changes or record a successful return. Do not assume file/DB/network side effects can be rolled back.
- `<description>`, `<comment-start>`, and `<comment-end>` do not execute. A comment pair may appear anywhere an element can, and inside the text of `<step>`, `<description>`, `<goto>`, `<exit>`, and `<input>`. It cannot appear inside a start tag. Comment markers and their text are excluded from executor content. `<scope name>` may contain `<step>`, `<description>`, `<input>`, `<exit>`, `<scope>`, and comment markers. `<goto>` stays on the workflow. A truthy `<exit stop="scope">` ends the scope that contains it and continues after that scope. `stop="all"` ends the run. Omit `stop` to end the current scope. An `<exit>` on the workflow ends the run. `static` is metadata. `step`, `scope`, and `input` names are unique in the workflow and are a single path segment.
- A `<step>` requires `name` and `executor`. Optional attributes are `config` (JSON object), `output` (JSON Schema), `retry` (positive integer of extra attempts), `timeout` (integer milliseconds from 1 through 2147483647), and `static`. Direct text and CDATA are the executor content. Unknown executors are rejected during validate. XML `config` must not set `executor`. LLM settings are `model`, `key`, `maxOutputTokens`, `temperature`, and `reasoningEffort`.
- Keep `schemas/workflow.xsd` authoritative; do not silently add XML tags or commands.

## Architecture boundaries

- `src/xml`: parse and validate input.
- `src/app.ts`: application API for validate, build, execute, run, and status.
- `src/core`: workflow model, container definition, container traversal, and semantic validation. `src/runtime/path.ts` is the only state and return path resolver. `<goto target>` uses that same function. A loaded workflow keeps `EnvironmentConfiguration` separate from the root container. Nested `<scope>` containers share that container structure and inherit the workflow environment.
- `src/runtime`: workflow context, invocation, bootstrap, node visits, and container execution lifecycle. Container definitions stay static. Runtime `ContainerExecution` and `ContainerInstance` own run-time identity, cancellation, resource ownership, and cleanup. Child cancellation follows the parent execution and parent instance. Cleanup failure is retained and stops later sequential nodes. A successful outcome is committed only after cleanup. Concurrent `openRoot()` calls share one initialization. Each resource close callback runs once. A finished root lifecycle cannot start another execution. After the root opens, it owns `WorkerManager` cleanup for that run. A committed root outcome is the run terminal authority; bootstrap falls back to the original error and cancellation signal only when no root outcome exists.
- `src/events`: execution event contract, publisher, JSONL sink, run state projector, and replay.
- `src/loaders/js.ts`: JavaScript loader; `src/loaders/ts.ts`: TypeScript loader.
- `src/resources`: resource requirement resolution and environment cache.
- `src/builder`: workflow artifact collection, cache, and build result.
- `src/generator`: JavaScript program generation and program cache.
- `src/adapters/node`: Node.js runtime, npm install, artifact compilation, expression execution, and the local Node worker.
- `src/workers`: worker contract and run-scoped worker manager.
- Do not introduce Docker or other language runtimes into v0.0.0.
- `src/runners`: persistent artifact worker, subscription CLI, or the AI Gateway.
- `examples`: small runnable workflows.

## Acceptance criteria

After `pnpm install && pnpm run build`:

1. `orcell validate examples/hello.xml` exits 0.
2. Invalid XML or invalid XSD attribute exits nonzero without executing code.
3. `orcell exec examples/hello.xml` prints a count of 2.
4. `orcell exec examples/dependencies.xml` installs the workflow dependencies once (npm network required first time).
5. A run creates `.workflow/<timestamp>-<id>.log` in the current working directory and reuses `.workflow/environments/<hash>/` on subsequent executions.
6. `pnpm test` passes.

## Known gaps

- Environment reuse is an exact match of the workflow's Node.js version, platform, architecture, and dependency specs.
- Only JavaScript/TypeScript code runners exist.
- No sandbox, imported local TS compilation, parallelism, or persistence across runs.
- Static container model unifies workflow and scope structure. Container execution lifecycle is implemented for sequential runs. Container output, isolated containers, triggers, concurrency, and container timeout are not implemented.
- A CLI `SIGKILL` can still leave a detached process group. That remains technical debt.
- v0.1.0 freezes the XSD, `wf`, and the environment rules. v0.0.0 keeps those and changes the CLI: `exec` runs a workflow file, `alias` records a name, and `run` executes that name.

When changing this project, first preserve a working `validate` + `exec` path, and keep the CLI scope minimal.
