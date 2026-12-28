# Orcell Design Principles

Phase 1 review draft.

1. **Minimal and sufficient core.** The core execution language contains workflow, scope, step, input and output. `description` and `comment` are metadata only and do not change execution. Do not add a dedicated element or attribute just because an application feature is common.
2. **Composition before intrinsics.** First compose supported elements. Then use ordinary step functions and existing generic Runtime API operations. If a concise surface form is useful, expand it as a macro. Add a new runtime primitive only when existing ones cannot preserve the required semantics; a core syntax addition is the last resort.
3. **Native JavaScript.** Steps are ordinary functions with explicit input and return values. Input/output use native JavaScript expressions, including IIFEs and awaited promise results. Do not invent an expression DSL or require ordinary functions to depend on Orcell.
4. **Hierarchy and explicit data flow.** Workflow and scope delimit containers, each invocation owns an isolated context, and data crosses boundaries through inputs/outputs. Step executions do not create container contexts. Explicit runtime imports are controlled operations, not arbitrary access to shared state.
5. **Structured execution.** Sequential is the default. Explicitly launched tasks, even non-blocking ones, are owned, tracked, and joined or cancelled by their enclosing instance. A failure propagates and closes the owning hierarchy in the MVP; cleanup is mandatory.
6. **Resource ownership.** Register resource cleanup at acquisition. Distinguish holding an instance alive from ordinary execution and from entering closing. Do not rely solely on a final sequential step for cleanup.
7. **Compile, do not interpret the whole source tree.** Generate executable JavaScript and ordinary callable function modules. Use a common runtime for the invariants of execution. Do not regenerate a new scheduler in every workflow or retain a full XML/definition tree just to interpret it.
8. **Human-readable generation.** Use complete descriptive names (workflow rather than wf), independent artifact directories with the generated entry filename `workflow.gen.mjs`, and executable-child-index-based function module paths. Preserve original node IDs as metadata, XML-relative import resolution, module isolation, deterministic grouping and references; grouping is an optimization, not a semantic change. Workflow identity remains the original source path.
9. **MVP fail-fast.** Do not add recoverable workflow errors, retries or failure-isolation options prematurely. Future macros can add expressive control if supported by primitives.
10. **Small, verified phases.** Follow the verification, commit authorization and phase gates in [AGENTS.md](../AGENTS.md). Review new public interfaces before implementation.

The goal is a small, programmable execution model that can eventually express richer workflow behaviors using its own building blocks. Self-hosting and a public macro facility are future work, not prerequisites for MVP acceptance.

## Development workflow direction

This direction guides later development automation. It does not add core syntax, runtime features or public contracts.

- Move programmable agent duties into the workflow over time.
- Prefer programs for flow control, data transfer, validation, retry and recovery.
- Keep LLM work on tasks that need reasoning, judgment or generation.
- Leave flow control and model replacement with the user.
- Balance cost, quality, speed and context continuity across the whole task.
