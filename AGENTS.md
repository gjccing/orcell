# Orcell development guidance

## Intent

Orcell is a step-based XML workflow engine, not a visual editor. A workflow is a sequence of isolated steps. The package manager is pnpm.

## Commands

- `pnpm install`
- `pnpm run typecheck`
- `pnpm run build`
- `pnpm test`

CLI commands are `validate`, `build`, `exec`, `alias`, `run`, and `status`. Keep the CLI scope minimal. Preserve a working `validate` + `exec` path.

## Architecture boundaries

- `src/xml`: parse and validate input. `schemas/workflow.xsd` is the external language contract.
- `src/app.ts`: application API.
- `src/core`: static workflow and container model. `src/runtime/path.ts` is the only state, return, and goto path resolver.
- `src/runtime`: context, invocation, bootstrap, visits, and container lifecycle. Definitions stay static. Runtime objects own identity, cancellation, resources, and cleanup.
- `src/events`: event contract, publisher, JSONL sink, projector, and replay.
- Keep `src/resources`, `src/builder`, `src/generator`, `src/adapters/node`, `src/workers`, `src/loaders`, `src/runners`, and `src/executors` on their current responsibilities.
- Do not introduce Docker or other language runtimes into v0.0.0.

## Non-negotiable behavior

- `validate` does not download, install, build, prepare an environment, start a worker, call a model, or execute.
- `build` stdout is only the absolute generated program path.
- `exec` builds, then executes. `run <name>` executes the recorded workflow as `exec`. An alias name is one token.
- `status` replays a log and does not execute. A log without a terminal event is the last observed state.
- Each run owns a distinct Workflow Context. Failed, timed-out, cancelled, or output-invalid attempts do not commit context or record a successful return. File, database, and network side effects are not rolled back.
- Each container runs its `<input>` steps first, then the other steps in document order. A `<goto>`, `<exit>`, or prompt expression that returns undefined fails the run.
- One workflow uses one environment and at most one persistent Node worker per run. Timeout is retryable. Run cancellation is not. `stdout` and `stderr` stay user-facing; returns and pending state changes travel over worker IPC.
- A committed root outcome is the run terminal authority. Cleanup failure is retained and stops later sequential nodes. A finished root lifecycle cannot start another execution.
- Keep `schemas/workflow.xsd` authoritative. Do not silently add XML tags or commands.

## Acceptance

After `pnpm install && pnpm run build`:

1. `orcell validate examples/hello.xml` exits 0.
2. Invalid XML or an invalid XSD attribute exits nonzero without executing code.
3. `orcell exec examples/hello.xml` prints a count of 2.
4. `orcell exec examples/dependencies.xml` installs the workflow dependencies once.
5. A run creates `.workflow/<timestamp>-<id>.log` in the current working directory and reuses `.workflow/environments/<hash>/` on later executions.
6. `pnpm test` passes.

## Documentation Policy

- Source code, types, schemas, and tests are the primary sources of truth.
- Generate comprehensive documentation during release preparation.
- Do not create or update detailed documentation during routine development unless explicitly requested.
- Keep AGENTS.md concise and focused on development constraints.
- Keep README.md minimal.
- Update schemas when external language contracts change.
- Preserve important architectural decisions that cannot be inferred from source code.
- Read only files relevant to the current task.
- Avoid generating development reports as repository files.
