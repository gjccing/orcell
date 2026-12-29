# Persistent development run state

Run state is independent of [progress.json](progress.json). `progress.json` remains the handoff record for Orcell itself.

## Location

```text
.workflow/development/{planId}/{runId}/state.json
.workflow/development/{planId}/{runId}/history.jsonl
```

`.workflow/` is ignored by Git. Different plan IDs and run IDs use different directories.

## Recorded fields

A run can store schema version, plan ID, plan content hash, run ID, workspace, branch, current phase, current stage, status, base SHA, candidate SHA, agent, session ID, attempts, budget, pending decision reference, pending action, test evidence, review verdict, failure reason and resume time. Unknown values stay `null`. The helpers do not invent SHAs, session IDs or verdicts.

State may store a log reference. It must not store an API key, a complete prompt or a raw agent response. Full agent audit logs belong to 10.5.9.3.

## Checkpoint rules

- Load treats only `ENOENT` as a missing record.
- Corrupt, illegal, JSON `null` or unsupported-version records stay on disk and are not overwritten.
- Initialize refuses an existing completed run and refuses to replace an existing valid run.
- Update requires the current plan hash. A changed plan cannot reuse old progress.
- Atomic write uses a unique exclusive temporary file. This call removes that temporary file only after creating it. Atomic write is not cross-process lock protection.
- Intent is saved before an external operation. Outcome is saved afterwards. An unfinished intent remains on reload and is not treated as success.

Workspace locking belongs to 10.5.9.2.
