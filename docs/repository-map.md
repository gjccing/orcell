# Orcell repository map

| Path | Responsibility and first regression tests |
| --- | --- |
| `src/language/` | XML and expression parsing, structural rules, metadata and model. Start with `xml-parse`, `structure-validate`, `metadata`, `model-transform` and `expression-evaluator`. |
| `src/kernel/` | Execution, scheduling, task and resource ownership, cancellation, context isolation and event production. Start with `container-lifecycle`, `context`, `cancellation`, `runtime-control` and `runtime-stability`. |
| `src/compiler/` | Load and expand XML, validate definitions, resolve child workflows and schemas, generate JavaScript and emit artifacts. Start with `extensions`, `slots`, `composition`, `data-contracts` or `workflow-artifact`. |
| `src/observability/` | Project live and replayed events. Start with `observability`. |
| `src/cli/`, `src/cli.ts`, `bin/` | Command routing, output, signals and project-local installation selection. Start with `cli`, `cli-runtime` and `host-project`. |
| `tests/`, `examples/` | Runtime regression tests, compile-time API assertions, fixtures and runnable integration examples. Start with `acceptance`, `host` or `event-host` for end-to-end behavior. |
| `scripts/`, `docs/` | Build seed, development checks and measurements, architecture and language contracts. |

The package exports `orcell` (`src/index.ts`), `orcell/runtime` (`src/runtime.ts`) and
`orcell/events` (`src/events.ts`). The executable enters through `bin/orcell.mjs`
and resolves the appropriate installation's compiled `src/cli.ts`.
`src/generated-runtime.ts` is the generated program's interface to the kernel.

For runtime capability changes, start with `tests/kernel-capabilities.test.mjs`
for isolation, settlement, resource ownership and races. The workspace extension
in `tests/fixtures/kernel-capabilities/` runs through compilation and module
execution in `tests/kernel-policy.test.mjs`. Use `runtime-stability` for bounded
registries and live/replay parity. After building, run
`node --expose-gc tests/runtime-memory.mjs --verify` for the Phase 12 heap and reachability diagnostics.

The compiler consumes Language and Kernel. Compiler steps in `extensions.ts` and
`slots.ts` own expansion and composition. The public transformer types live in
`src/compiler/extension-api.ts`. Language owns XML and has no
dependency on execution. Kernel owns runtime operations and event production
without the XML parser or CLI. Observability consumes kernel event types while
its public adapter also invokes replay. CLI and package adapters compose these
layers. See [architecture.md](architecture.md) for the contracts.

## Internal workflows and build

- Compiler adapters enter `validate.xml`, `build.xml` or `emit.xml`. Validate
  shares `load.xml` and `compile.xml` with build and emit respectively. Compile
  resolves the workflow graph and calls `generate.xml`. Emit writes artifacts.
- CLI enters its four command XML files. Validate and build call the respective
  compiler workflows. Exec composes load and emit. Status and the public events
  adapter enter `observability/replay.xml`.
- Build runs TypeScript before `scripts/bootstrap.mjs` seeds the internal XML
  entries in `dist/` via the compiler's source, dependency and generator steps.
  `src/kernel/bootstrap.ts` loads those entries at runtime. Start with `bootstrap`
  for relocated entries and seed behavior. Start with `host-project` for
  installed extension resolution and CLI, library and direct artifact parity.

## Targeted lookup

Run these from the checkout with dependencies installed. Queries return JSON
with source locations and work before building Orcell.

```sh
pnpm repo:map deps compiler
pnpm repo:map reverse src/kernel/context.ts
pnpm repo:map workflows src/cli/exec.xml
pnpm repo:map steps src/compiler/load.xml
pnpm repo:map related src/observability/projector.ts
```

Dependencies cover static imports, re-exports, supported literal loads and URLs,
and enabled module-step and external-scope references. Related tests are suggestions from imports,
test names and integration ownership. Computed paths, generated strings and
host-loader choices require judgment. The query does not execute analyzed code.

`pnpm review:scope` compares the worktree, index and untracked files with
`HEAD` by default. Use `--base <ref>` for a wider review or add
`--head <ref>` to compare two commits.

| Scope | Review and tests |
| --- | --- |
| L1 | Review the local diff and run related tests. Documentation-only changes need no runtime suite. |
| L2 | Review the module and related dependencies. Run relevant regression and integration tests. |
| L3 | Review affected contracts. Run architecture checks, typecheck, build and the full suite. Add packaging or cross-version acceptance when the change calls for it. |

Deletion, unknown paths and analysis gaps in core source raise the review
scope. Treat generated or dynamic behavior and the suggested tests as inputs
to human review.

## Running checks

```sh
pnpm check:architecture
pnpm test:file tests/context.test.mjs
pnpm test:module src/kernel/context.ts
pnpm test:module observability
pnpm typecheck
pnpm test
```

`test:full` is an explicit spelling of `test`. Test commands build by default.
Use `--built` after a successful build of the same source when running multiple
test selections. Runtime tests print counts and the full log path. Failures
include the runner's case names, errors and stack locations. TypeScript
assertions (`tests/*.types.ts`) run through `pnpm typecheck`. HTTP acceptance
needs loopback access. Use both supported Node versions for compatibility,
major runtime changes, releases or an explicit acceptance requirement.
