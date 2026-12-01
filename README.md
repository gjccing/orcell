# Orcell

XML-defined workflows made of independent **Code Cells** and **LLM Cells**. Early-development TypeScript CLI, v0.0.5.

## Requirements

- Node.js **22+** and npm
- API key for LLM Cell examples (optional)
- Internet access for `npm install`, including environment-local dependencies when declared

## Get started

```bash
npm install
npm run build
npm link

orcell validate examples/hello.xml
orcell run examples/hello.xml
```

Run without global CLI linking: `node dist/cli.js run examples/hello.xml`.

### Exactly two commands

| Command | Meaning |
| --- | --- |
| `orcell validate path/to/workflow.xml` | XML syntax + `schemas/workflow.xsd` validation; no execution |
| `orcell run path/to/workflow.xml [arg...]` | Validate, then execute. Each scope runs its `<input>` steps first. A `<goto>` can continue at an earlier cell |

CLI usage errors return exit code 2; validation/execution errors return 1; success returns 0. `validate` prints `Valid XML/XSD:` and the absolute path. `run` streams cell output, then writes the last cell return: a string as text, any other value as JSON. A last return of `undefined` adds no final line. Validation rejects a `<goto>` whose target does not resolve to a code or LLM cell.

## Examples

- [`examples/hello.xml`](examples/hello.xml): two TypeScript cells exchanging state and return values. The run prints `Fetched 2 jobs` and a JSON count of 2.
- [`examples/versions.xml`](examples/versions.xml): one JavaScript cell on Node.js 22.9.0 and one TypeScript cell on Node.js 22.23.5. The first run downloads 22.23.5.
- [`examples/dependencies.xml`](examples/dependencies.xml): two JavaScript cells with matching npm dependencies; a shared cached environment gets prepared lazily on first use.
- [`examples/llm.xml`](examples/llm.xml): Vercel AI Gateway LLM cell with templating and JSON Schema output validation.
- [`examples/cursor.xml`](examples/cursor.xml): the same judgment, calling the Cursor Agent subscription CLI.
- [`examples/codex.xml`](examples/codex.xml): the same judgment, calling the Codex subscription CLI.
- [`examples/goto.xml`](examples/goto.xml): a TypeScript expression on Node.js 22.23.5 decides a `<goto>`. The first run downloads that runtime.
- [`examples/exit.xml`](examples/exit.xml): a truthy `<exit>` ends the current scope and continues after it.
- [`examples/input.xml`](examples/input.xml): an `<input>` runs before the other steps in its scope. A later cell reads it with `wf.input`.
- [`examples/expression.xml`](examples/expression.xml): each `{{ }}` in a Cursor Agent prompt is one expression line.
- [`examples/jobs.xml`](examples/jobs.xml): reads `--resume`, `--max-jobs`, and `--limit-score` through `<input>`, takes jobs from Get HN Jobs, and prints jobs scored above the minimum.

To run the LLM example through Vercel AI Gateway:

```bash
export AI_GATEWAY_API_KEY='your-key'
orcell run examples/llm.xml
```

`model` selects the backend. `cursor`, `claude`, and `codex` call that subscription CLI (`agent`, `claude`, or `codex`). A slash form such as `cursor/composer-2` selects a model. These cells leave `key`, `temperature`, `max-output-tokens`, and `reasoning-effort` unused. If the CLI is not signed in and the run is attached to a terminal, Orcell starts that CLI's own login and continues after it succeeds. The Cursor Agent workspace is the directory where `orcell` was started. Any other `provider/model` calls AI Gateway. `key` is the environment variable that holds the API key; a `env:` prefix is removed, and an omitted `key` reads `AI_GATEWAY_API_KEY`. `temperature` runs from 0 through 2 and is sent only to AI Gateway, as are `max-output-tokens` and `reasoning-effort`. Each LLM call stops after 120 seconds. After each call, the run log records a `usage` event with `attempt`, `inputTokens`, `outputTokens`, and `totalTokens`, plus `cachedInputTokens` or `reasoningTokens` when that backend reports them. A cell with `<output>` accepts a JSON value in prose or a markdown fence. `retry` is a positive integer. `retry="2"` calls the model up to two more times when the reply still does not match the schema or the call fails. Omit `retry` and the cell stops after one call. A missing API key, a signed-out CLI, or a login that does not finish stops the cell on that attempt.

```bash
orcell run examples/cursor.xml
orcell run examples/codex.xml
orcell run examples/goto.xml
orcell run examples/expression.xml
```

`examples/jobs.xml` reads `--resume`, `--max-jobs`, and `--limit-score` from the arguments after the workflow file. `<input>` binds those flags. `--max-jobs` and `--limit-score` are optional and default to 8 and 80. The resume may be a PDF or a text file. Pass an absolute path: the cell that reads it runs with the environment cache as its working directory. It reads that many cards from https://gethnjobs.com/. A truncated card is filled from the Hacker News post linked on that card. Nested scopes, relative return paths, `<exit>`, and `<goto target>` carry each card through the loop. `wf.getReturns("/next-job").length` is how many cards have been visited. The resume, job, and score cells set `reasoning-effort="low"` and `retry="2"`. A subscription CLI keeps its own reasoning setting.

```bash
orcell run examples/jobs.xml --resume /path/to/resume.pdf
orcell run examples/jobs.xml --resume /path/to/resume.pdf --max-jobs 8 --limit-score 80
```

## JavaScript / TypeScript loader layout

XML `lang` must be the full name: `lang="javascript"` or `lang="typescript"`. Abbreviations (`js`, `ts`) are not accepted.

- `src/loaders/js.ts` — JavaScript source loader (no compilation).
- `src/loaders/ts.ts` — TypeScript transpilation to ESM.
- `src/loaders/environment.ts` — shared lazy Node.js environment/cache and npm dependencies.

Both languages use the same process worker. A code cell is an ES module and exports `default function (wf)`. No Docker and no other language runtimes in v0.0.5.

`<workflow>` may set `lang` and `version` for expressions. They use the same definitions as `<code>`: `javascript` or `typescript`, and an optional Node.js `major.minor.patch`. Omit `lang` for JavaScript. Omit `version` to use the Node that is running Orcell. A run prepares that environment before any cell. Code cells keep their own `lang` and `version`.

`wf.arg(n)` returns the command-line argument at index `n`. Index 0 is the first argument after the workflow filename, and a missing index is undefined. A negative index or an index that is not an integer throws. `wf.args()` returns every argument in order. A code cell calls both on `wf`. A `<goto>` condition, an `<exit>` condition, an `<input>` expression, and each `{{ }}` in a prompt call the same methods.

`<input name="label"><![CDATA["kept"]]></input>` uses that same expression line, and its result may be any value. `<input>` may appear on the workflow or inside a `<scope>`. The workflow and each scope run their own inputs first, in the order those inputs appear, and then run the other steps in document order. `wf.input("label")` reads the value. A missing name is undefined. `code`, `llm`, `scope`, and `input` names are unique in the workflow. A name is one path segment: it cannot contain `/`, and it cannot be `.` or `..`.

Inside an LLM prompt, each `{{ }}` is one expression line in that environment, the same kind of line a `<goto>` condition runs. It calls `wf.getState`, `wf.getReturn`, `wf.getReturns`, `wf.env`, `wf.arg`, `wf.args`, or `wf.input`, and it cannot change state. An expression that returns undefined fails the run. State and return paths use `/`. A path that starts with `/` begins at `wf`: `wf.getReturn("/cell")`, `wf.getReturn("/box/cell")`, and `wf.getReturn("/outer/inner/cell")`. A path without that prefix is relative to the scope containing the expression. `./cell` is the current scope, `../cell` is its parent, and `../../cell` continues upward. `wf.getState("n")` reads the nearest `n` on the current scope or an ancestor. `./n` reads only the current scope, `../n` reads that ancestor's own value, and `/n` reads the root scope. `wf.setState` writes the current scope, so it accepts `n` and `./n`. A parent scope has no path into a child scope's state. `wf.getReturn` reads the latest visit of a cell whose path resolves. `wf.getReturns` reads every visit of that cell, in order. A cell with no visit is undefined from `getReturn` and an empty list from `getReturns`. A string is inserted as text; any other value is JSON. The prompt text can be CDATA, so the line can contain `<`.

`wf` is the root scope. `<scope name="resume">` is a child scope and may contain `<code>`, `<llm>`, `<description>`, `<input>`, `<exit>`, and another `<scope>`. `name` is required, unique in the workflow, and is a single path segment. Cells still run in document order. `<description>` still does not execute. A `<goto>` condition runs at the root scope.

`<goto target="/inc"><![CDATA[wf.getState('n') < 3]]></goto>` runs that same kind of expression line. The condition is the element text, so CDATA can hold `<`. `target` is the same path `wf.getReturn` uses, resolved by that one path rule from the scope that contains the `<goto>`. A truthy result continues execution at that code or LLM cell. A falsy result continues with the next element. A condition that returns undefined fails the run. A backward goto repeats until its condition becomes falsy. `<goto>` stays outside `<scope>`, so its paths start at `wf`.

`<exit stop="scope"><![CDATA[wf.getState("./stop") === true]]></exit>` uses that same expression line. `stop="scope"` ends the scope that contains the `<exit>`, including any nested scope still inside it, and execution continues with the next step after that scope. `stop="all"` ends the run from any scope. Omit `stop` to end the current scope. A falsy result continues with the next element. A condition that returns undefined fails the run. An `<exit>` on the workflow ends the run either way.

`code.version` is an optional **Node.js runtime version for both JavaScript and TypeScript cells** (for example, `22.14.0`). The XSD only checks that the value is nonempty; the loader requires `major.minor.patch`. Omit it, or set the release that is already running Orcell, and that process is used. Any other release is downloaded from nodejs.org into `.workflow/runtimes/node/<version>/` on first use. The TypeScript compiler version is selected internally by the TypeScript loader and cannot be specified by `code.version`.

## Runtime files

A workflow run stores environment and logs in the directory where `orcell` is executed, under `.workflow/`:

```text
.workflow/
├── 2026-...-....log
├── runtimes/node/<version>/   # official Node.js build when code.version differs
└── environments/
    └── <environment-sha256>/
        ├── package.json
        ├── package-lock.json        # when npm dependencies exist
        ├── node_modules/           # when npm dependencies exist
        ├── .ready.json
        └── cells/<code-sha256>.mjs
```

An environment is reused only when the Node.js version, platform, architecture, and normalized dependency specs match exactly. JavaScript and TypeScript cells can share that environment; TypeScript transpilation has its own code cache key. Each code cell and each expression still uses a fresh OS process, with that environment directory as its working directory. A relative file path inside a cell is resolved there.

By default, Code Cells run with the invoking user's permissions. Only run trusted XML workflows and package dependencies.

## Development

```bash
npm run typecheck
npm test
npm run build
```

Detailed architecture and IPC: [docs/architecture.md](docs/architecture.md).

## Later

1. Share one environment among code cells whose Node.js `version` and `dependencies` are compatible ranges, not only exact matches.
2. Bound a run: a timeout for code cells, and a lock so two processes cannot prepare the same environment at once. v0.1.0 then freezes the XSD, the two commands, `wf`, log events, and the environment rules.
3. Show each step's scope path in the run log, and record its duration in milliseconds.
