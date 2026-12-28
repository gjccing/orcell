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
| 10.5.7 | Codex planner/reviewer adapter | Verify local availability separately. Supply relevant documents, approved spec and exact diff. Test PASS, CHANGES_REQUESTED and BLOCKED. Require usable structured output. No working-tree edits by reviewer |
| 10.5.8 | Terminal human interaction | Show a focused question and alternatives, wait for an explicit answer, record it and resume the same phase. Cover cancel and EOF. No silent default |
| 10.5.9 | Development controller and XML entry | Execute one authorized phase. Acquire baseline, plan, clarify, implement, verify candidate, review, repair or pause. Persist run-specific progress outside tracked source. Never trust agent-reported SHAs without checking Git |
| 10.5.10 | Acceptance | Use an isolated fixture repository. Demonstrate a question, failed review, repair, pass and final notification. Also cover malformed responses, stale base, cancellation, exhausted budget and cleanup. Live execution requires owner approval |

For 10.5.7 onward, write the detailed spec only after reviewing the preceding candidate. Do not assume an editor subscription supplies a headless CLI or external API access.
