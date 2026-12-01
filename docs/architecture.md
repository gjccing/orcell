# Orcell v0.0.5 architecture

## Scope

Exactly two CLI commands: `orcell validate <path>` and `orcell run <path> [arg...]`. Arguments after the workflow file are available to the run as `wf.arg` and `wf.args`. The workflow interprets them. The CLI does not define flags of its own.

## Execution

```
CLI
  └─ XML + XSD validation
     └─ XML Parser
        └─ Orchestrator (sequential)
           ├─ Workflow Context (per run)
           ├─ Environment Cache (lazy) + js.ts / ts.ts language loaders
           │  └─ Environment cache <cwd>/.workflow/environments/<sha256>/
           │     ├─ package.json, optional package-lock.json, node_modules/
           │     └─ cells/<code-sha256>.mjs
           ├─ Code Runner (fresh child process per invocation)
           │  ├─ stdin: context snapshot
           │  ├─ stdout/stderr: user output and errors
           │  └─ fd 3: return + state changes + context access events
           ├─ LLM Runner (subscription CLI, or Vercel AI Gateway)
           └─ <cwd>/.workflow/<timestamp>-<id>.log (JSON Lines)
```

## Isolation and caching

- Environment cache key is SHA-256 of canonicalized Node runtime version, operating system, architecture, and normalized dependency specifications. JS and TS may share a Node environment; code compilation is cached separately by source, language, and compiler version.
- The first cell to use an environment creates it lazily. Cells whose runtime, platform, architecture, and dependency specs match exactly reuse it without another `npm install`. Range compatibility is later work.
- Dependencies resolve through the environment-local `node_modules`; compiled cell modules live **inside** that environment so Node ESM resolution works.
- The environment is cached, but the process is **not**. Every cell invocation launches a new Node child process; module singletons are not reused.
- `package-lock.json` records the versions actually installed. Cache creation isn't yet concurrency-safe against simultaneous separate CLI processes preparing the same environment.
- `version` specifies the Node.js runtime for **both** JavaScript and TypeScript cells. The loader requires `major.minor.patch`. The Node running Orcell is used when the attribute is omitted or names that same release; any other release is downloaded from nodejs.org into `.workflow/runtimes/node/<version>/` and used for that cell and its `npm install`. The TypeScript compiler is fixed by the TypeScript loader.
- `<workflow lang version>` selects the expression environment with those same rules. It has no dependencies. Omitted `lang` means JavaScript. Code cells do not inherit these attributes. Each `{{ }}` in a prompt, and each `<goto>`, `<exit>`, and `<input>` expression, runs there as one JavaScript or TypeScript expression. Prompt, goto, and exit expressions can read `wf` and cannot change state. An `<input>` expression may return any value.

## Workflow Context

`wf.getState(path)`, `wf.setState(path, value)`, `wf.getReturn(path)`, `wf.getReturns(path)`, `wf.env(name)`, `wf.arg(index)`, `wf.args()`, `wf.input(name)`. `wf.arg(0)` is the first argument after the workflow filename on `orcell run`. A missing index is undefined. `wf.args()` returns every argument in order. `wf.input(name)` reads the value of an `<input>`. Names are unique in the workflow, and a missing name is undefined. `wf` is the root scope. State paths, return paths, and `<goto target>` are resolved by one path function. A leading `/` starts at `wf`, `./` is the current scope, and `../` walks toward `wf`. A cell's return is `/cell` on the workflow, `/box/cell` inside a scope, and `/outer/inner/cell` when scopes are nested. `wf.getState("n")` reads the nearest key on the current scope or an ancestor. `./n`, `../n`, and `/n` read that scope's own key. `wf.setState` writes the current scope. A path into a child scope's state is rejected. `wf.getReturn` and `wf.getReturns` read any cell whose path resolves.

- Each run starts with a fresh context.
- Child processes receive a snapshot on stdin: the caller's scope path, each ancestor's own state, every cell return, the command-line arguments, and the `<input>` values recorded so far. Writes are committed to that cell's scope only on successful return. A later cell in the same scope can read those keys with `./key`. A nested cell can read them with `../key` or a bare key, which walks toward `wf`. The enclosing scope keeps its own values.
- `stdout` and `stderr` stream to the terminal. A separate fd 3 carries the protocol JSON.
- A code cell can access the entire invoking user's OS environment and files. Only run trusted workflows.

## MVP limitations

- `<goto target>` evaluates its element text as one expression line. CDATA can hold `<`, and surrounding whitespace is removed. `target` is resolved by the same path function as `wf.getReturn`, from the scope that contains the `<goto>`. A truthy result continues at that code or LLM cell; a falsy result continues with the next element. A backward goto repeats until its condition becomes falsy. `<exit>` evaluates the same kind of line in the scope that contains it. `stop="scope"`, the default, skips the rest of that scope and continues after it. `stop="all"` ends the run. On the workflow, either value ends the run. There is no workflow loop. One `<llm>` visit calls the model once. `retry` is an optional positive integer of extra calls after a rejected schema reply or a failed call; omitted means no retry.
- Only `lang="javascript"` and `lang="typescript"` are accepted (no `js` or `ts` aliases). Python and multi-runtime support are not present.
- Per-cell dependency install uses npm and needs access to the npm registry (unless packages are cached). Install scripts run with the invoking user's permissions.
- No TypeScript full type-check of cell source, no automatic transpilation of imported TS files.
- No cross-run persistent State, scheduling, parallelism, retry, run cancellation, sandbox, or execution timeout for Code Cells.
- No transactional rollback of file/DB/network side effects.
- `<description>` and comment markers are non-executable; `static` is planner metadata only. `<scope name>` may contain `<code>`, `<llm>`, `<description>`, `<input>`, `<exit>`, and `<scope>`. Entering a scope runs its `<input>` steps first, in document order. The other steps still run in document order until a truthy `<exit>` ends that scope. State written in a scope stays in that scope.
- An LLM cell calls Cursor Agent, Claude Code, or Codex when `model` is `cursor`, `claude`, or `codex` (optionally `cursor/name` and the same for the other two). If that CLI is not signed in, a terminal run starts its login and continues afterward. Any other `provider/model` calls Vercel AI Gateway and needs an API key in the process environment. `examples/llm.xml` reads `AI_GATEWAY_API_KEY`. A finished call writes a `usage` event to the run log with input, output, and total tokens.
- Logs contain Context values and output. Do not commit `.workflow/`.
- Local relative JS/TS module imports from the original XML directory are not remapped in this MVP; package imports from the environment's `node_modules` work through standard Node resolution.
