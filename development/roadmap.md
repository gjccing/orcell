# Roadmap after the core MVP

Phases 1–10 delivered the TypeScript core. Later work restored events, monitoring and four CLI commands. The [handoff](README.md) identifies the code baseline. This plan describes sequencing and acceptance goals. Only the active spec is executable.

## Start with a small development loop

10.5 → 11 → 13 → 14 → 16 → 17 → 18 → 19 → 20. Schedule 12 when a measured lifetime problem requires it. Defer 15 until repeated patterns justify syntax. Reuse working 10.5 components in 14 and 16.

| Phase | Proposed slices in order | Exit evidence |
| --- | --- | --- |
| [10.5 Development automation bootstrap](phases/README.md) | Knowledge, decisions, roles, templates, checkpoints, Cursor, Codex, human questions, controller, acceptance | One bounded implementation and review round can pause, accept an answer and resume |
| 11 Project foundation | 11.1 dependency inventory, 11.2 source layout, 11.3 public boundaries, 11.4 root detection, 11.5 output migration, 11.6 config, 11.7 resolution, 11.8 local/global installs, 11.9 init, 11.10 integration | CLI and library work in a project and with a single XML file. Test nested cwd, symlinks and existing logs before changing defaults |
| 12 Runtime stabilization | 12.1 result ownership, 12.2 handle proposal, 12.3 release references, 12.4 cross-step transfer, 12.5 stress, 12.6 artifact retention, 12.7 acceptance | Measured long-lived memory behavior and an approved contract for repeat waits and ID transfer |
| 13 Composition | 13.1 workflow module contract, 13.2 resolution, 13.3 graph, 13.4 cycles, 13.5 compile, 13.6 bindings, 13.7 failure and cancellation, 13.8 events, 13.9 integration | Nested workflows preserve isolation, tracing and cleanup. XML as step src is a proposal |
| 14 Local agents | 14.1 capability inventory, 14.2 shared contract, 14.3 process lifecycle, 14.4 Cursor, 14.5 typed output, 14.6 streaming, 14.7 cancellation, 14.8 permissions, 14.9 usage, 14.10 acceptance, 14.11 other providers | Use verified capabilities. Preserve unknown cost as unknown. Additional providers are optional |
| 15 Macros | 15.1 contract, 15.2 registration, 15.3 expansion before validation, 15.4 children and attributes, 15.5 source mapping, 15.6 recursion guard, 15.7 user macros, 15.8 agent, 15.9 control flow, 15.10 acceptance | Expansion has equivalent core behavior and useful source diagnostics. Never add retry by silently weakening fail-fast |
| 16 Self-development | 16.1 commands, 16.2 build, 16.3 test, 16.4 typecheck, 16.5 implement, 16.6 review, 16.7 fix, 16.8 Git, 16.9 approval, 16.10 budgets, 16.11 end-to-end | One approved phase proceeds through tested changes, independent review and notification with auditable stop conditions |
| 17 Compiler self-hosting | 17.1 native boundary, 17.2 adapters, 17.3 parse, 17.4 validate, 17.5 transform, 17.6 expressions, 17.7 modules, 17.8 entry, 17.9 artifacts, 17.10 assembly, 17.11 differential tests | Both pipelines agree on fixtures, diagnostics and behavior. Preserve existing transform validation order. Convert orchestration where it helps |
| 18 Host self-hosting | 18.1 build, 18.2 execute, 18.3 validate, 18.4 CLI build, 18.5 exec, 18.6 status, 18.7 compatibility | Preserve exports, stdout/stderr, cancellation and exit codes. Avoid recursive CLI startup |
| 19 Bootstrap | 19.1 pin Stage 0, 19.2 build Stage 1, 19.3 rebuild Stage 2, 19.4 deterministic generation, 19.5 compare, 19.6 clean build, 19.7 recovery, 19.8 acceptance | Rebuild from pinned inputs without hidden Stage 0 delegation. Compare normalized files and behavior, document every excluded field |
| 20 Distribution | 20.1 public API, 20.2 packaging, 20.3 templates, 20.4 docs, 20.5 CI, 20.6 release | Clean install and smoke tests, owner approval before publishing |

## Decisions still open

- What are the project root and config precedence rules? How will users find existing .workflow logs after migration?
- How can completed results be reclaimed without breaking repeated waits, isolation and transfer of IDs?
- Which native components remain trusted? How will absolute paths, generated runtime URLs and build directory identities affect reproducibility?
- Which local tools, models and accounts are available? Which may edit, run commands, incur cost and push? Set explicit budgets, allowed paths and branches before unattended operation.
- Which decisions require a human pause, and how should an interrupted session resume? Terminal waiting is possible now. Durable resumption is future work.
