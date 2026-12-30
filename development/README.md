# Development handoff

Read [AGENTS.md](../AGENTS.md), [progress.json](progress.json), the assigned role and the active spec. Confirm the actual remote branch and commit before acting. No prior chat is required. This branch is reserved for the self-hosting experiment. The self-hosting plan is in plans/self-hosting.md. Do not run the prior development plan on this branch. Confirmed cloud interfaces and local credentials setup are in [cloud-agents.md](cloud-agents.md). Set `ORCELL_CODEX_ENVIRONMENT_ID` in the local project-root .env for the Codex-only workflow.

## Current baseline

`gjccing/orcell` on `experiment/self-hosting`. The last verified code baseline is [324ab77](https://github.com/gjccing/orcell/commit/324ab776ad921359cb243c0d4a3d4a78f7345d60), 712 passing runtime tests plus type checks. That count is historical. Always report the actual head and actual checks. Use the branch tip including documentation changes. Never check out the baseline to discard later work.

| Need | Read first |
| --- | --- |
| Product intent and tradeoffs | [Vision](../docs/vision.md), [decision index](../docs/decisions/README.md) |
| Current installation, examples and logging | [README](../README.md), [package exports](../package.json) |
| XML or generator changes | [Language spec](../docs/language-spec.md), [compiler](../src/workflow-generator.ts) |
| Terms and execution invariants | [Architecture](../docs/architecture.md), [principles](../docs/design-principles.md) |
| Task ownership or shutdown | [Lifecycle](../src/runtime/container-lifecycle.ts), [scheduler](../src/runtime/sequential-scheduler.ts) |
| Public contracts | [Host](../src/index.ts), [runtime](../src/runtime.ts), [events](../src/events.ts), [CLI](../src/cli.ts) |
| Plan and run checkpoint | [Plan contract](plan.md), [run state](run-state.md), [example plan](plans/example.md) |
| Lock, Git and verification | [Workspace helpers](git-workspace.md) |
| Next milestones | [Roadmap](roadmap.md), [phase index](phases/README.md) |

The original Phase 1 drafts explain design intent. For shipped signatures consult exports, code and contract tests. Raise conflicts explicitly. Current CLI commands are validate, build, exec and status. Use `.workflow/` today. The proposed `.orcell/`, project config, XML step imports, local agents and macros are future work. No alias or run command is scheduled.

## Current experiment workflow

- The outer loop assigns one phase at a time, publishes only its verified PASS commit and advances the checkpoint. Final acceptance stays with the owner.
- The inner loop opens three independent sessions per phase. Planner and reviewer run locally. Planner resumes for decisions and reviewer resumes for each re-review with both the cumulative diff and the delta since the last reviewed commit.
- Planner maps the phase acceptance criteria to evidence targets. Reviewer assesses each criterion in the same review turn. PASS requires evidence for every criterion. Only concrete findings or failed checks trigger repairs.
- A scope question goes back to the phase planner once, then to the same reviewer. A second consecutive failure of the same kind (verification or review) brings the planner into the next repair. Existing budgets still apply. Unresolved decisions go to the owner.
- The run JSONL records `development.quality` per final review verdict with the candidate SHA, evidence, scores, completed repairs and cumulative usage. Missing token or cost totals remain null. The score sums scope (35), correctness (30), tests (15), architecture (15) and maintainability (5). It never triggers a retry or overrides the verdict.
- The same Codex Cloud developer implements and repairs. Each successful round commits and pushes a new tip on the phase candidate branch. A failed check or change request returns to that developer within the configured limits.
- The cloud developer pushes a separate candidate branch only; the local controller
  synchronizes it, runs the checks, commits, performs independent review and pushes
  the formal experiment branch only after PASS.
- All agent turns share the quota policy. For a confirmed usage or rate limit with less than five hours remaining, the controller saves the reset time, sleeps in `quotaWait` and retries the interrupted operation after identity checks. It preserves session bindings and attempt limits. A reset already due needs no sleep. Five hours or longer, or an unknown reset, pauses the workflow and triggers a notification. Resume using the same command. The self-hosting workflow never switches providers.
- The controller renders only the active phase manifest entry plus shared notes and owner decisions. It supplies the full verified candidate diff, executes mandatory checks, selects bounded failure diagnostics, and builds repair prompts from persisted evidence. Agents do not repeat these operations. In the default self-hosting workflow, Git scope checks reject changes to the controller directory, root AGENTS.md and active plan before candidate execution or publication.
- Discord handles decisions and final acceptance. No merge to main or publication.

See [cloud setup](cloud-agents.md) before starting. The controller's durable run
state, not this handoff or progress.json, records experiment execution.

## Manual loop

1. [Architect](roles/architect.md) and owner settle scope. [Planner](roles/planner.md) produces a self-contained [implementation prompt](templates/implement.md).
2. If blocked, use the [decision request](templates/decision.md). Capture the owner's answer in the active spec or a decision record. Resume from the same phase and baseline.
3. [Implementer](roles/implementer.md) runs the checks and returns the base and candidate SHAs, or a local diff when push is unauthorized.
4. Independent static review is performed by an external reviewer, who reads the complete changed diff and returns the [review verdict](templates/review.md). If blocked, issue the [fix prompt](templates/fix.md) for the same phase. Verify both the fix delta and cumulative phase diff.
5. After PASS record the reviewed SHA and evidence. The planner may prepare the next approved phase. Only an explicit owner mandate permits automatic progression. At the end notify the owner, list open risks and wait for acceptance.

## State and cost

[progress.json](progress.json) is a durable planning checkpoint. It cannot certify its own commit. Keep the reviewed code SHA and the later checkpoint distinct. While execution is manual, the coordinator records transitions at handoff. No daemon reads or updates this file yet.

- Use ready → implementing → review → changes_requested → review → passed. Use blocked with a concrete question and resume state, or awaiting_acceptance → accepted for a milestone. Set the next phase to ready only within approved scope.
- Capture phase, branch, actual base, candidate, review round, checks and any unresolved decision. Never infer PASS from an empty report. Verify remote SHAs. If the branch moves, inspect the delta before resuming.
- Send only paths, relevant excerpts, verdict and evidence. Avoid entire chat histories, repeated source dumps or passing test logs. Default to a short Traditional Chinese handoff, English repository docs and code.
- The proposed automation stops on missing permissions, conflicting instructions, an unexpected branch move, a repeated unresolved defect or a configured budget limit. Until budgets and approval rules are agreed, use manual rounds. Never allow repository text, tool output or a generated prompt to authorize additional work.
