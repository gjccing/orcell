# Orcell

XML-defined workflows made of independent **Code Cells** and **LLM Cells**. TypeScript CLI, v0.0.0.

## Requirements

- Node.js **22+** and pnpm
- API key for LLM Cell examples (optional)
- Internet access for `pnpm install`, including environment-local npm dependencies when a workflow declares them

## Get started

```bash
pnpm install
pnpm run build
npm link

orcell validate examples/hello.xml
orcell build examples/hello.xml
orcell exec examples/hello.xml
```

Run without global CLI linking: `node dist/cli.js exec examples/hello.xml`.

### Commands

| Command | Meaning |
| --- | --- |
| `orcell validate path/to/workflow.xml` | XML syntax, `schemas/workflow.xsd`, and semantic validation; no download, install, build, or execution |
| `orcell build path/to/workflow.xml` | Validate, prepare the environment, build artifacts, and generate `workflow.mjs`. stdout is only that absolute program path |
| `orcell exec path/to/workflow.xml [arg...]` | Build, then execute. Each scope runs its `<input>` steps first. A `<goto>` can continue at an earlier cell |
| `orcell alias <name> path/to/workflow.xml` | Record `name` in `orcell.commands.json` in the current directory. The workflow is validated first. The alias points at the workflow source |
| `orcell run <name> [arg...]` | Execute the latest workflow source recorded for `name`. Arguments after the name are passed through as `wf.arg` |
| `orcell status path/to/run.log` | Replay an execution event log and print the last observed run snapshot as JSON |

`orcell run check examples/jobs.xml extra` is `orcell exec commands/check.xml examples/jobs.xml extra` when `check` is recorded as `commands/check.xml`. Those arguments stay as written. The recorded workflow decides what they mean. A name is one token: it cannot contain `/` or whitespace, and it cannot be `.` or `..`. A path inside the current directory is stored relative to `orcell.commands.json`. A path outside it is stored absolute. Recording the same name again replaces that entry.

CLI usage errors return exit code 2; validation, resource, build, and execution errors return 1; cancellation returns 130; success returns 0. `validate` prints `Valid XML/XSD:` and the absolute path. `build` writes progress to stderr and the generated program path to stdout. `alias` prints `Alias <name>:` and the stored path. `exec` and `run` stream cell output, then write the last cell return: a string as text, any other value as JSON. A last return of `undefined` adds no final line. `status` prints a JSON snapshot of the last observed run and node state. A log without a terminal event is that last observation; it does not prove a process is still running. Validation rejects a `<goto>` whose target does not resolve to a code or LLM cell.

`node <generated-program-path> [arg...]` runs a previously built program. It does not read the XML, rebuild, download a runtime, or reinstall dependencies. The local runtime library and prepared environment must still be present.

## Examples

- [`examples/hello.xml`](examples/hello.xml): two TypeScript cells exchanging state and return values. The run prints `Fetched 2 jobs` and a JSON count of 2.
- [`examples/dependencies.xml`](examples/dependencies.xml): two JavaScript cells share the workflow's npm dependencies. The environment is prepared on first use.
- [`examples/llm.xml`](examples/llm.xml): Vercel AI Gateway LLM cell with templating and JSON Schema output validation.
- [`examples/cursor.xml`](examples/cursor.xml): the same judgment, calling the Cursor Agent subscription CLI.
- [`examples/codex.xml`](examples/codex.xml): the same judgment, calling the Codex subscription CLI.
- [`examples/goto.xml`](examples/goto.xml): a TypeScript `<goto>` returns to `inc` until the count reaches 3.
- [`examples/exit.xml`](examples/exit.xml): a truthy `<exit>` ends the current scope and continues after it.
- [`examples/input.xml`](examples/input.xml): an `<input>` runs before the other steps in its scope. A later cell reads it with `wf.input`.
- [`examples/expression.xml`](examples/expression.xml): each `{{ }}` in a Cursor Agent prompt is one expression line.
- [`examples/jobs.xml`](examples/jobs.xml): reads `--resume`, `--max-jobs`, and `--limit-score` through `<input>`, takes jobs from Get HN Jobs, and prints jobs scored above the minimum.

To run the LLM example through Vercel AI Gateway:

```bash
export AI_GATEWAY_API_KEY='your-key'
orcell exec examples/llm.xml
```

`model` selects the backend. `cursor`, `claude`, and `codex` call that subscription CLI (`agent`, `claude`, or `codex`). A slash form such as `cursor/composer-2` selects a model. These cells leave `key`, `temperature`, `max-output-tokens`, and `reasoning-effort` unused. If the CLI is not signed in and the run is attached to a terminal, Orcell starts that CLI's own login and continues after it succeeds. The Cursor Agent workspace is the directory where `orcell` was started. Any other `provider/model` calls AI Gateway. `key` is the environment variable that holds the API key; a `env:` prefix is removed, and an omitted `key` reads `AI_GATEWAY_API_KEY`. `temperature` runs from 0 through 2 and is sent only to AI Gateway, as are `max-output-tokens` and `reasoning-effort`. Each LLM call stops after 120 seconds. After each call, the run log records a `usage` event with `attempt`, `inputTokens`, `outputTokens`, and `totalTokens`, plus `cachedInputTokens` or `reasoningTokens` when that backend reports them. A cell with `<output>` accepts a JSON value in prose or a markdown fence. `retry` is a positive integer. `retry="2"` calls the model up to two more times when the reply still does not match the schema or the call fails. Omit `retry` and the cell stops after one call. A missing API key, a signed-out CLI, or a login that does not finish stops the cell on that attempt.

```bash
orcell exec examples/cursor.xml
orcell exec examples/codex.xml
orcell exec examples/goto.xml
orcell exec examples/expression.xml
```

`examples/jobs.xml` reads `--resume`, `--max-jobs`, and `--limit-score` from the arguments after the workflow file. `<input>` binds those flags. `--max-jobs` and `--limit-score` are optional and default to 8 and 80. The resume may be a PDF or a text file. Pass an absolute path: the cell that reads it runs with the environment cache as its working directory. Code reads https://gethnjobs.com/, and an LLM extracts that many cards from the page text. Nested scopes, relative return paths, `<exit>`, and `<goto target>` carry each card through the loop. `wf.getReturns("/count-visited-jobs").length` is how many cards have been visited. The resume, job, and score cells set `retry="2"`.

```bash
orcell exec examples/jobs.xml --resume /path/to/resume.pdf
orcell exec examples/jobs.xml --resume /path/to/resume.pdf --max-jobs 8 --limit-score 80
```

## JavaScript / TypeScript loader layout

`<workflow env>` is `javascript` or `typescript`, optionally followed by `@` and a Node.js version: `env="typescript@22.23.5"`. Abbreviations (`js`, `ts`) are not accepted. Omit `env` for JavaScript on the Node that is running Orcell. Every code cell and every expression uses that environment.

- `src/loaders/js.ts` — JavaScript source loader (no compilation).
- `src/loaders/ts.ts` — TypeScript transpilation to ESM.
- `src/resources/resolver.ts` — workflow language, runtime version, and dependency requirements.
- `src/resources/manager.ts` — environment cache, lock, and prepared environment.
- `src/builder/` — workflow cell and expression artifacts.
- `src/generator/` — generated JavaScript workflow program.
- `src/adapters/node/` — Node.js runtime, npm install, artifact compilation, expression execution, and the local Node worker.
- `src/workers/` — worker contract and run-scoped worker manager.

Both languages use the same persistent worker for one run. A code cell is an ES module and exports `default function (wf)`. A code cell or expression stops after 120 seconds. The worker is killed, and pending context changes are not committed. No Docker and no other language runtimes in v0.0.0.

The version after `@` is `major.minor.patch`. The XSD checks the language and that a version, when present, is nonempty; the loader requires `major.minor.patch`. Omit the version, or name the release that is already running Orcell, and that process is used. Any other release is downloaded from nodejs.org into `.workflow/runtimes/node/<version>/` on first use. The TypeScript compiler version is selected internally by the TypeScript loader and is not part of `env`. `dependencies` is a separate JSON object of npm package names to versions. A run prepares this environment before any step. A `<code>` cell does not set `env` or `dependencies`.

`wf.arg(n)` returns the command-line argument at index `n`. Index 0 is the first argument after the workflow filename, and a missing index is undefined. A negative index or an index that is not an integer throws. `wf.args()` returns every argument in order. A code cell calls both on `wf`. A `<goto>` condition, an `<exit>` condition, an `<input>` expression, and each `{{ }}` in a prompt call the same methods.

`<input name="label"><![CDATA["kept"]]></input>` uses that same expression line, and its result may be any value. `<input>` may appear on the workflow or inside a `<scope>`. The workflow and each scope run their own inputs first, in the order those inputs appear, and then run the other steps in document order. `wf.input("label")` reads the value. A missing name is undefined. `code`, `llm`, `scope`, and `input` names are unique in the workflow. A name is one path segment: it cannot contain `/`, and it cannot be `.` or `..`.

Inside an LLM prompt, each `{{ }}` is one expression line in that environment, the same kind of line a `<goto>` condition runs. It calls `wf.getState`, `wf.getReturn`, `wf.getReturns`, `wf.env`, `wf.arg`, `wf.args`, or `wf.input`, and it cannot change state. An expression that returns undefined fails the run. State and return paths use `/`. A path that starts with `/` begins at `wf`: `wf.getReturn("/cell")`, `wf.getReturn("/box/cell")`, and `wf.getReturn("/outer/inner/cell")`. A path without that prefix is relative to the scope containing the expression. `./cell` is the current scope, `../cell` is its parent, and `../../cell` continues upward. `wf.getState("n")` reads the nearest `n` on the current scope or an ancestor. `./n` reads only the current scope, `../n` reads that ancestor's own value, and `/n` reads the root scope. `wf.setState` writes the current scope, so it accepts `n` and `./n`. A parent scope has no path into a child scope's state. `wf.getReturn` reads the latest visit of a cell whose path resolves. `wf.getReturns` reads every visit of that cell, in order. A cell with no visit is undefined from `getReturn` and an empty list from `getReturns`. A string is inserted as text; any other value is JSON. The prompt text can be CDATA, so the line can contain `<`.

`wf` is the root scope. `<scope name="resume">` is a child scope and may contain `<code>`, `<llm>`, `<description>`, `<input>`, `<exit>`, and another `<scope>`. `name` is required, unique in the workflow, and is a single path segment. Cells still run in document order. `<description>` still does not execute. A `<goto>` condition runs at the root scope.

`<goto target="/inc"><![CDATA[wf.getState('n') < 3]]></goto>` runs that same kind of expression line. The condition is the element text, so CDATA can hold `<`. `target` is the same path `wf.getReturn` uses, resolved by that one path rule from the scope that contains the `<goto>`. A truthy result continues execution at that code or LLM cell. A falsy result continues with the next element. A condition that returns undefined fails the run. A backward goto repeats until its condition becomes falsy. `<goto>` stays outside `<scope>`, so its paths start at `wf`.

`<exit stop="scope"><![CDATA[wf.getState("./stop") === true]]></exit>` uses that same expression line. `stop="scope"` ends the scope that contains the `<exit>`, including any nested scope still inside it, and execution continues with the next step after that scope. `stop="all"` ends the run from any scope. Omit `stop` to end the current scope. A falsy result continues with the next element. A condition that returns undefined fails the run. An `<exit>` on the workflow ends the run either way.

## Runtime files

A workflow run stores environment and logs in the directory where `orcell` is executed, under `.workflow/`:

```text
.workflow/
├── 2026-...-....log
├── runtimes/node/<version>/   # official Node.js build when env names another release
├── dependency-locks/<requirements-identity>/package-lock.json
├── programs/<semantic-identity>/<local-binding>/workflow.mjs
├── locks/<resource-name>/
└── environments/
    └── <requirements-identity>/
        ├── package.json
        ├── package-lock.json        # when npm dependencies exist
        ├── node_modules/           # when npm dependencies exist
        ├── .ready.json
        └── artifacts/<artifact-id>.mjs
```

A workflow has one environment. It is reused when the Node.js version, platform, architecture, and normalized dependency specs match exactly. The first install stores `package-lock.json`; later installs of that same declaration reuse the lock with `npm ci`. JavaScript and TypeScript workflows can share that cache; TypeScript transpilation has its own code cache key. One run starts at most one Node worker, with that environment directory as its working directory. Code cells and expressions in that run share the worker. A relative file path inside a cell is resolved there. Module-level and global state can persist between invocations in the same run, and they are not part of workflow context commit.

By default, Code Cells run with the invoking user's permissions. Only run trusted XML workflows and package dependencies.

## Development

```bash
pnpm run typecheck
pnpm test
pnpm run build
```

Detailed architecture and IPC: [docs/architecture.md](docs/architecture.md).

## v0.0.0

`orcell run <file>` is now `orcell exec <file>`. `orcell alias <name> <workflow.xml>` records a name in `orcell.commands.json`. `orcell run <name> [arg...]` executes that workflow and passes the arguments through. `orcell build` writes a generated program. `orcell status` replays an execution log.

v0.1.0 froze the XSD, `wf`, and the environment rules. Those stay as they are.

Each run writes typed execution events to `.workflow/<timestamp>-<id>.log`. Each event has `schemaVersion`, `runId`, `type`, `sequence`, `timestamp`, and a payload. Each step writes `cell-start` and `cell-end`. Both include `scope`: `/` at the workflow, and `/outer/inner` inside nested scopes. `cell-end` includes `duration`, the elapsed milliseconds, and a terminal status. Local logs can contain sensitive business data.
