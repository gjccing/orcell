# Architectural decisions

These decisions are not fully recoverable from a single source file.

- v0.1.0 froze the XSD, `wf` contract, and environment rules. Do not change those contracts without an explicit versioned decision.
- The generated JavaScript program owns control flow. The runtime does not interpret a workflow tree.
- The generated program target is independent of the cell language, so a later cell language can still be scheduled by JavaScript.
- v0.0.0 is Node.js only. Do not add Docker or other language runtimes without a new decision.
- Container output, isolated containers, triggers, concurrency, container timeout, sandboxing, and cross-run persistence are deferred.
- A CLI `SIGKILL` can still leave a detached process group. That remains technical debt.
