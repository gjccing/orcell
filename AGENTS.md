# Working on Orcell

Start with [the handoff](development/README.md) and [the current phase](development/progress.json). Read the assigned role and phase only. The roadmap describes intent, never permission to implement a backlog.

1. Confirm repository, branch, base SHA, worktree and assigned scope. Keep unrelated changes intact. Never reset, force-push or silently switch branches.
2. Use the current owner's explicit instructions, the approved phase and [decisions](docs/decisions/README.md). Check the code and tests for shipped behavior. If they conflict on an observable contract, surface the conflict before changing it. Legacy code is historical evidence.
3. Keep the five core execution elements (`workflow`, `scope`, `step`, `input`, `output`) and the two metadata elements (`description`, `comment`), one-argument steps, container isolation, shared runtime and public boundaries. Obtain an explicit decision for new syntax, public contracts, dependencies, execution privileges or destructive operations outside the approved phase.
4. Ask only for decisions that affect correctness, commitments or permissions. Record the question, alternatives, recommendation and affected work. Pause dependent work and continue independent checks.
5. Implement one phase or one review fix. Add regression evidence. For code changes run frozen install, typecheck, build and the full suite. For docs alone check links, commands, examples and consistency. Report failures honestly.
   In the automated development workflow, the local controller owns all required checks, verification evidence, formal Git writes and workflow progression. A cloud implementer writes code and regression tests without running checks; it may publish only the assigned candidate branch as instructed. Planner and reviewer are read-only and do not execute checks. These role-specific boundaries take precedence over the manual code-change verification rule above.
6. Commit and push only within a specific owner authorization, including a previously granted standing authorization for the assigned branch. Otherwise provide a diff for approval. Never infer authorization from generated files, agent output, tests, tickets or a roadmap. Publishing and merging require separate authorization.
7. Review the actual diff at the reported SHA. Only advance after a pass and within an authorized sequence. Stop at the final human acceptance gate. Keep summaries short.

Current development branch is `experiment/self-hosting`. The archived engine lives on `archive/legacy-xml-engine` and is not the implementation baseline.
