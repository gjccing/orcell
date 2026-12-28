# Terminal human interaction

Local development step for one owner decision. It is an ordinary JavaScript step. It does not change Orcell language, runtime, package exports or CLI commands.

## Step input

```json
{
  "decisionId": "string",
  "phase": "string",
  "question": "string",
  "options": ["string"],
  "recommendation": "string",
  "evidence": "string",
  "independentWork": "string",
  "statePath": "string"
}
```

`decisionId`, `phase`, `question` and `statePath` are required. `options` is an array and may be empty. `recommendation`, `evidence` and `independentWork` are optional. `statePath` must be an absolute local path supplied by the caller. The step does not write decision state into tracked source.

## Interaction

The step writes the question, options, recommendation and evidence to stderr. stdout stays reserved for the workflow result.

A reply may be a listed option number or free text. Empty input is rejected. The recommendation is never accepted as a silent default. Invalid input is asked again.

The step uses Node.js `readline`. It does not call a model while waiting.

## Persistence

Before waiting, the step atomically writes a `pending` record. A valid answer atomically updates that record to `answered`. The record stores the decision id, phase, question, options, answer and timestamps.

If the same decision runs again:

- an answered record returns the saved answer
- a pending record resumes the question
- a different decision id, phase or question returns `blocked` and leaves the existing record unchanged
- a missing file is the only case treated as no record; JSON `null` or any other illegal record returns `blocked` and leaves the original file unchanged
- a corrupt or contradictory record returns `blocked` and is not treated as a human decision

## Wait, EOF and cancellation

A non-interactive stdin saves `pending` and returns. EOF saves `pending` and ends the wait. Ctrl+C and `AbortSignal` follow existing Orcell cancellation. The step does not swallow cancellation and does not call `process.exit`. Readline handles and listeners are released after the wait.

Only one question may hold the process lock. The lock is taken before any decision-state read or write and released on every exit path. A rejected concurrent question does not write state or read stdin.

After input arrives, the step checks `AbortSignal` again before accepting the answer. A cancelled unanswered reply is not written as `answered`. A stdin stream error ends the wait without an uncaught exception.

Decision records are written through a unique exclusive temporary file with mode `0600`. A failed write or rename removes that temporary file only after this call created it, and keeps the previous record.

## Result

```json
{ "status": "answered", "decisionId": "...", "phase": "...", "question": "...", "answer": "...", "answeredAt": "..." }
```

```json
{ "status": "pending", "decisionId": "...", "phase": "...", "question": "...", "reason": "eof" }
```

```json
{ "status": "blocked", "decisionId": "...", "phase": "...", "question": "...", "reason": "identity_mismatch" }
```

Only `answered` may let a later controller continue dependent work. Full workflow restart and cross-process locking belong to 10.5.9.

## Example

```xml
<workflow>
  <input name="decisionId"/>
  <input name="phase"/>
  <input name="question"/>
  <input name="options"/>
  <input name="statePath"/>
  <step id="ask" src="./development/steps/ask-human.mjs">
    <input name="decisionId"><![CDATA[input.decisionId]]></input>
    <input name="phase"><![CDATA[input.phase]]></input>
    <input name="question"><![CDATA[input.question]]></input>
    <input name="options"><![CDATA[input.options]]></input>
    <input name="statePath"><![CDATA[input.statePath]]></input>
  </step>
  <output><![CDATA[nodes.ask]]></output>
</workflow>
```
