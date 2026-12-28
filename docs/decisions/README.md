# Architecture decisions

These records capture the rationale behind the rewrite. Accepted decisions describe the current baseline or stated direction. Implementation proposals and unanswered questions live in the [roadmap](../../development/roadmap.md). Record a replacement with its rationale and link the superseded decision when a contract changes.

| Decision | What a reviewer should protect |
| --- | --- |
| [001 — Core language](001-core.md) | Five core execution elements, two metadata elements, and ordinary functions |
| [002 — Data flow](002-data.md) | Container ownership and explicit boundaries |
| [003 — Execution](003-execution.md) | Task identity, shutdown and resource ownership |
| [004 — Compilation](004-compilation.md) | Generated ESM, resolution behavior, and metadata sidecars |
| [005 — Events](005-events.md) | Failure attribution and publication semantics |
| [006 — Product boundaries](006-boundaries.md) | Independent tool, external adapters, human control |
