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
| `orcell run path/to/workflow.xml [arg...]` | Validate, then execute cells in document order |

CLI usage errors return exit code 2; validation/execution errors return 1; success returns 0.

## Examples

- [`examples/hello.xml`](examples/hello.xml): two TypeScript cells exchanging state and return values.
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

`model` selects the backend. `cursor`, `claude`, and `codex` call that subscription CLI (`agent`, `claude`, or `codex`). A slash form such as `cursor/composer-2` selects a model. These cells do not read `key`, and they ignore `temperature`, `max-output-tokens`, and `reasoning-effort`. If the CLI is not signed in and the run is attached to a terminal, Orcell starts that CLI's own login and continues after it succeeds. Any other `provider/model` calls AI Gateway. After each LLM call, the run log records a `usage` event with `inputTokens`, `outputTokens`, and `totalTokens`. A cell with `<output>` accepts a JSON value wrapped in prose. `retry="2"` calls the model up to two more times when the reply still does not match the schema or the call fails. Omit `retry` and the cell stops after one call. A missing API key or a signed-out CLI is not retried.

```bash
orcell run examples/cursor.xml
orcell run examples/codex.xml
orcell run examples/goto.xml
orcell run examples/expression.xml
```

`examples/jobs.xml` reads `--resume`, `--max-jobs`, and `--limit-score` from the arguments after the workflow file. `<input>` binds those flags. `--max-jobs` and `--limit-score` are optional and default to 8 and 80. The resume may be a PDF or a text file. It reads that many cards from https://gethnjobs.com/. A truncated card is filled from the Hacker News post linked on that card. Nested scopes, relative return paths, `<exit>`, and `<goto target>` carry each card through the loop. The resume, job, and score cells set retry="2".

```bash
orcell run examples/jobs.xml --resume ./resume.pdf
orcell run examples/jobs.xml --resume ./resume.pdf --max-jobs 8 --limit-score 80
```

## JavaScript / TypeScript loader layout

XML `lang` must be the full name: `lang="javascript"` or `lang="typescript"`. Abbreviations (`js`, `ts`) are not accepted.

- `src/loaders/js.ts` — JavaScript source loader (no compilation).
- `src/loaders/ts.ts` — TypeScript transpilation to ESM.
- `src/loaders/environment.ts` — shared lazy Node.js environment/cache and npm dependencies.

Both languages use the same process worker. No Docker and no other language runtimes in v0.0.5.

`<workflow>` may set `lang` and `version` for expressions. They use the same definitions as `<code>`: `javascript` or `typescript`, and an optional Node.js `major.minor.patch`. Omit `lang` for JavaScript. Omit `version` to use the Node that is running Orcell. A run prepares that environment before any cell. Code cells keep their own `lang` and `version`.

`wf.arg(n)` returns the command-line argument at index `n`. Index 0 is the first argument after the workflow filename, and a missing index is undefined. `wf.args()` returns every argument in order. A code cell calls both on `wf`. A `<goto>` condition, an `<exit>` condition, an `<input>` expression, and each `{{ }}` in a prompt call the same methods.

`<input name="label"><![CDATA["kept"]]></input>` uses that same expression line, and its result may be any value. `<input>` may appear on the workflow or inside a `<scope>`. Entering a scope runs that scope's inputs first, in the order they appear, and then runs its other steps in document order. `wf.input("label")` reads the value. A missing name is undefined. Names are unique in the workflow.

Inside an LLM prompt, each `{{ }}` is one expression line in that environment, the same kind of line a `<goto>` condition runs. It calls `wf.getState`, `wf.getReturn`, `wf.getReturns`, `wf.env`, `wf.arg`, `wf.args`, or `wf.input`, and it cannot change state. State and return paths use `/`. A path that starts with `/` begins at `wf`: `wf.getReturn("/cell")`, `wf.getReturn("/box/cell")`, and `wf.getReturn("/outer/inner/cell")`. A path without that prefix is relative to the scope containing the expression. `./cell` is the current scope, `../cell` is its parent, and `../../cell` continues upward. `wf.getState("n")` reads the nearest `n` on the current scope or an ancestor. `./n` reads only the current scope, `../n` reads that ancestor's own value, and `/n` reads the root scope. `wf.setState` writes the current scope, so it accepts `n` and `./n`. A parent scope has no path into a child scope's state. `wf.getReturn` and `wf.getReturns` read any cell whose path resolves. A string is inserted as text; any other value is JSON. The prompt text can be CDATA, so the line can contain `<`.

`wf` is the root scope. `<scope name="resume">` is a child scope and may contain `<code>`, `<llm>`, `<description>`, `<input>`, `<exit>`, and another `<scope>`. `name` is required, unique in the workflow, and is a single path segment. Cells still run in document order. `<description>` still does not execute. A `<goto>` condition runs at the root scope.

`<goto target="/inc"><![CDATA[wf.getState('n') < 3]]></goto>` runs that same kind of expression line. The condition is the element text, so CDATA can hold `<`. `target` is the same path `wf.getReturn` uses, resolved by that one path rule from the scope that contains the `<goto>`. A truthy result continues execution at that code or LLM cell. A falsy result continues with the next element. A backward goto repeats until its condition becomes falsy. `<goto>` stays outside `<scope>`, so its paths start at `wf`.

`<exit stop="scope"><![CDATA[wf.getState("./stop") === true]]></exit>` uses that same expression line. `stop="scope"` ends the scope that contains the `<exit>`, including any nested scope still inside it, and execution continues with the next step after that scope. `stop="all"` ends the run from any scope. Omit `stop` to end the current scope. A falsy result continues with the next element. An `<exit>` on the workflow ends the run either way.

`code.version` is an optional **Node.js runtime version for both JavaScript and TypeScript cells** (for example, `22.14.0`). The XSD only checks that the value is nonempty; the loader requires `major.minor.patch`. Omit it to use the Node that is running Orcell. Set it to run that cell on that release; a different release is downloaded from nodejs.org into `.workflow/runtimes/node/<version>/` on first use. The TypeScript compiler version is selected internally by the TypeScript loader and cannot be specified by `code.version`.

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

An environment is reused only when the Node.js version, platform, architecture, and normalized dependency specs match exactly. JavaScript and TypeScript cells can share that environment; TypeScript transpilation has its own code cache key. Each cell execution still uses a fresh OS process.

By default, Code Cells run with the invoking user's permissions. Only run trusted XML workflows and package dependencies.

## Development

```bash
npm run typecheck
npm test
npm run build
```

Detailed architecture and IPC: [docs/architecture.md](docs/architecture.md).

## Later

1. Add a workflow loop. A `<goto>` can revisit a cell until its condition is falsy. A loop is still needed to judge one item at a time instead of placing every item in a single prompt.
2. Share one environment among code cells whose Node.js `version` and `dependencies` are compatible ranges, not only exact matches.
3. Bound a run: a timeout for code cells, and a lock so two processes cannot prepare the same environment at once. v0.1.0 then freezes the XSD, the two commands, `wf`, log events, and the environment rules.
