# Frontend bootstrap inventory

Build frontend.xml with the existing buildWorkflow and pass its entryPath
and a candidate XML path to loadFrontend. Only the trusted frontend runs.
The candidate's inline source and external paths remain model data.

- Node and the locked TypeScript toolchain produce dist so the seed and
  external JS steps can import the same native implementations.
- Stage 0 alone drives the initial read, parse, validate and transform
  sequence for frontend.xml and supplies the independent orchestration
  oracle (workflow-source and transformWorkflow). The existing public
  build and CLI still need these paths, so no source file is seed-only.
- XML decoding (xmldom and xml-parse) stays shared for strict parsing,
  node kinds and coordinates. Structure validation preserves ordered
  issues. Metadata expansion and model transformation preserve disabled
  content, anonymous children and source fragments. Core model types
  define the contract between these operations and code generation.
- Expression, function module and workflow generators still emit bindings,
  imports and execution order. Artifact writing and module resolution
  provide isolated entries and source-relative imports. Acorn remains
  for static inline validation in the existing public validation API.
- The runtime and generated runtime bridge start entries, bind inputs,
  isolate scopes and manage tasks, cancellation, failures and observation.
  The public host and CLI preserve startup and diagnostic behavior.
  frontend.mjs handles filesystem paths and reconstructs public errors
  outside the runtime so source issues travel as ordinary values.

## Physical source lines

Count UTF-8 lines including blanks and comments once per file, using
the plan's baseline groups for src/**/*.ts and bin/orcell.mjs plus
the following additions under self-hosting.

| Group | Lines |
| --- | ---: |
| Runtime, resolution and observability | 2811 |
| Host and CLI including frontend.mjs (12) | 273 |
| Existing compiler including shared XML parser (278) | 2291 |
| Parse, validate and transform JS steps | 23 |
| Workflow XML | 17 |
| Active handwritten total | 5415 |
| Exclusively seed-only source | 0 |
| Checked-in generated code | 0 |
| New differential harness and fixtures (excluded) | 76 |

Growth over 5363 is 52 lines (0.97%). The test creates one temporary
generated entry with no inline modules. Its line count and transpiled
dist output are unmeasured and excluded from handwritten source.
