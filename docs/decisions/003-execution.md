# 003 — Managed execution (accepted)

Default execution is sequential. Only named default results enter nodes. Explicit invocations return owner-local task IDs. Repeated waits remain valid. A task ID may travel as data but lookup never searches another container. A host RunHandle controls a whole run. It is distinct from the proposed Task Handle.

Fail fast on managed failures even when nobody waits. Close admission, request cooperative cancellation, start resource disposal and drain tasks. New work created during normal drain must be observed. Register cleanup at acquisition. A final sequential step alone can be skipped on failure. Preserve the first execution failure over later cleanup failures or sibling cancellations.

Terminal results currently remain reachable for repeated wait calls. Limiting log history does not solve that memory cost. TTL, explicit disposal, GC-backed handles and cross-step transfer are undecided. Do not change invoke or wait until the owner resolves these tradeoffs.

Evidence: [failure propagation](../../tests/failure-propagation.test.mjs), [resource lifecycle](../../tests/resource-registry.test.mjs), [scheduler](../../tests/sequential-scheduler.test.mjs).
