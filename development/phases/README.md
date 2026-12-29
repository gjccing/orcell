# Phase 10.5 specifications

Goal: reduce manual handoffs before the full project refactor. Use existing JavaScript steps and Host APIs. Keep this development tooling separate from Orcell packages, XML syntax and runtime. No paid agent call or unattended Git operation follows from this document.

| ID | Deliverable | Acceptance |
| --- | --- | --- |
| 10.5.1 | [Vision](../../docs/vision.md) and [handoff](../README.md) | A fresh session can locate the current code, invariants and open questions |
| 10.5.2 | [Six ADRs](../../docs/decisions/README.md) | Each identifies a choice, its consequences and an alternative or failure mode |
| 10.5.3 | [Architect](../roles/architect.md), [planner](../roles/planner.md), [implementer](../roles/implementer.md), [reviewer](../roles/reviewer.md) | Planning, implementation, independent review and human authority are distinct |
| 10.5.4 | [Implement](../templates/implement.md), [review](../templates/review.md), [fix](../templates/fix.md), [clarify](../templates/decision.md) | Prompts identify exact scope and evidence without requiring chat history |
| 10.5.5 | [Roadmap](../roadmap.md), [checkpoint](../progress.json), active spec | One next phase with an explicit stop condition |
| [10.5.6](10.5.6.md) | Cursor adapter | Verified local interface, fixture-backed single invocation, no nested paid calls |
| 10.5.6.1 | Metadata support | `description` and `comment` preserve intent without changing execution |
| [10.5.7](10.5.7.md) | Codex and Cursor agent adapters | Verify local availability separately. Keep generic adapters separate from planner/reviewer helpers. Test PASS, CHANGES_REQUESTED and BLOCKED. Require usable structured output. No working-tree edits by reviewer |
| [10.5.8](10.5.8.md) | Terminal human interaction | Show a focused question and alternatives, wait for an explicit answer, record it and resume the same phase. Cover cancel and EOF. No silent default |
| [10.5.9.1](10.5.9.1.md) | Plan contract and persistent run state | Load a shared Markdown plan, persist isolated run checkpoints outside tracked source, and keep unfinished intent. No controller, Git automation or workspace lock |
| [10.5.9.2](10.5.9.2.md) | Workspace lock, Git operations and verification runner | Lock one workspace, inspect and write Git with authorization, and run caller-supplied checks. No controller loop or agent invocation |
| 10.5.9 | Development controller and XML entry | Execute one authorized phase. Acquire baseline, plan, clarify, implement, verify candidate, review, repair or pause. Persist run-specific progress outside tracked source. Never trust agent-reported SHAs without checking Git |
| 10.5.10 | Acceptance | Use an isolated fixture repository. Demonstrate a question, failed review, repair, pass and final notification. Also cover malformed responses, stale base, cancellation, exhausted budget and cleanup. Live execution requires owner approval |

For 10.5.7 onward, write the detailed spec only after reviewing the preceding candidate. Do not assume an editor subscription supplies a headless CLI or external API access.

## Recovery requirements for 10.5.7 through 10.5.10

Carry these requirements into the phase prompts and reviews. Implement recovery in the development workflow using ordinary JavaScript steps and local storage. Keep Core, XML syntax and CLI unchanged.

- **Adapters (10.5.6 and 10.5.7).** Before controller integration, check what Cursor and Codex can reliably report. Distinguish quota exhaustion, transient rate limits, network errors and unknown failures. Preserve verified retry or reset times. Never guess from a generic exit code. Expose only sanitized signals. Catch recoverable errors inside the step before runtime fail-fast can skip checkpointing. Preserve cancellation.
- **Human decisions (10.5.8).** Persist the exact pending question and its phase. Resume only with an explicit answer. EOF, cancellation and an exhausted owner budget must never trigger automatic continuation.
- **Checkpoints (10.5.9).** Keep independent state per plan and run outside tracked source, separate from development/progress.json. Atomically persist intent before each agent invocation or Git side effect and outcome afterwards. Record plan identity and revision, phase, stage, agent, attempts, remaining budget, status, reason, optional resume time, branch, base and candidate SHAs, review verdict and test evidence. Keep a local history and protected prompt references. Exclude credentials and raw sensitive output.
- **Hybrid waiting.** Use a cancellable timer for short verified waits. For long or unknown waits, save state, release resources and exit. Reuse the same workflow invocation to resume. An exited process requires a manual restart or an explicitly configured external scheduler. Recheck time and budget on wake. Limit transient retries with backoff. Pause on unknown errors or exhausted retries. Never busy-loop or switch providers automatically.
- **Restart safety.** Lock each workspace against concurrent runs. On restart, verify plan, branch, local and remote commits, staged and unstaged diffs, untracked files and previous prompt and checks. Preserve unfinished work. Reconcile interrupted actions before retrying. If ownership, completion or remote state is ambiguous, pause for the owner. Never reset edits or blindly repeat an agent call, commit or push. Resume review at the exact candidate. Completed runs do nothing.
- **Acceptance (10.5.10).** Use fixtures and a controlled clock. Cover quota exhaustion during implementation and review, timer wake and cancellation, restart before and after reset, unknown reset time, interrupted edits and push, changed Git state, concurrent launches, retry limits, persisted questions, cleanup and completed-run replay. Verify no duplicate side effects or lost edits. No paid calls.
