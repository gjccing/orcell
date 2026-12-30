# Persistent development run state

Run state is a Development Workflow business contract. It is not an Orcell Core or general workflow specification. It is independent of [progress.json](progress.json). `progress.json` remains the handoff record for Orcell itself.

## Location

The caller supplies an absolute `stateRoot`. Development may default that root to:

```text
.workflow/development/
```

Each run then lives at:

```text
{stateRoot}/{planId}/{runId}/state.json
```

`.workflow/` is ignored by Git. Different plan IDs and run IDs use different directories. The caller may supply `stateRoot`, which is canonicalized. Under that root, the plan directory, run directory and `state.json` must not escape through a symlink or alias another run. A dangling symlink is not treated as a missing ordinary record.

Under the default root, `state.json` is the only file in the run directory. Prompts, schemas, agent output, audit records, environment checks, verification output, decisions and other evidence are `development.*` records in the `.workflow/*.jsonl` log that `orcell exec` prints, with credentials redacted. A `logRef` in `state.json` names the `runFile` field of such a record. Each restart opens a new log and reads earlier records from the previous ones, so keep every log of an unfinished run. Files written by older runs are still read. A custom `stateRoot` outside `.workflow/development/` keeps separate files.

## Authoritative checkpoint

`state.json` is the single authoritative record. It stores the current run fields and the history events together. One atomic write commits both. A failed write leaves the previous record unchanged. Atomic write is not cross-process lock protection.

History events keep `actionId`, `kind`, `phase`, `stage`, intent or outcome status, and outcome metadata when an action finishes. History must start with the initialization event. Each action needs a matching intent before its outcome, and the same action cannot repeat an intent or outcome. `pendingAction` must match the last action record. An unfinished intent cannot be ignored. A completed run cannot contain an unfinished intent. An inconsistent checkpoint is rejected and left unchanged. A completed `actionId` cannot be reused. A legal retry uses a new `actionId`.

## Recorded fields

A run can store schema version, plan ID, plan content hash, run ID, workspace, branch, current phase, current stage, status, base SHA, candidate SHA, agent, session ID, attempts, budget, pending decision reference, pending action, test evidence, review verdict, failure reason, resume time and history. Unknown values stay `null`. The helpers do not invent SHAs, session IDs or verdicts.

State may store a log reference. Test evidence stores the verification log reference, content hash, passed count and failed count. It must not store an API key, a complete prompt or a raw agent response. Full agent audit logs belong to 10.5.9.3.

## Checkpoint rules

- Load treats only `ENOENT` as a missing record.
- Load checks that the stored `planId` and `runId` match the request.
- Every mutation requires a SHA-256 `planHash`.
- Corrupt, illegal, JSON `null` or unsupported-version records stay on disk and are not overwritten.
- Initialize and every write use the same state validation.
- Workspace and branch identity cannot change after they are set. Git identity checks live in the 10.5.9.2 helpers.
- `pendingAction` and the matching history event must agree on outcome metadata and log reference.
- A completed run is immutable.
- An unfinished intent cannot be cleared, skipped or used to enter the next phase. Only paused or blocked status, pending decision, failure reason and resume time may be updated while that intent remains open.
- Outcome must match the pending action.
- Intent is saved before an external operation. Outcome is saved afterwards. An unfinished intent remains on reload and is not treated as success.
- Atomic write uses a unique exclusive temporary file. This call removes that temporary file only after creating it.

Workspace locking is implemented by the 10.5.9.2 helpers and is independent of this state root.
