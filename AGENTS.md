# Orcell development guidance

1. Read [the Repository Map](docs/repository-map.md) first. Start with the diff,
   its dependencies and related tests. Expand the investigation when evidence
   is insufficient.
2. Implement the authorized Phase and all specified subphases. Stop at its
   boundary. Preserve confirmed interfaces, execution semantics, architecture
   and syntax unless the Phase explicitly authorizes a change. Update the
   applicable contract for authorized changes.
3. Resolve routine implementation details independently. Ask only about
   decisions that materially change scope, architecture, public contracts or
   acceptance criteria, or when genuinely blocked. Continue independent work.
4. Establish the relevant baseline before editing. Use the architecture check
   for known rules and Git review scope to select tests. Use L1 for local
   checks, L2 for module regression and relevant integration tests, and L3 for
   cross-module review, typecheck, build and the complete suite. Use judgment
   to widen scope. Run dual-Node acceptance for compatibility, major runtime
   changes, releases or explicit requirements.
5. Run relevant checks for each subphase and the required final Phase checks.
   Reuse verified evidence and full test logs. Avoid repeating reads, tests
   or reporting without a change that warrants it.
6. Work on the authorized feature branch. When authorized, commit each tested
   subphase separately and push after final acceptance. Ask once if commit or
   push authorization is missing. Keep main unchanged and leave merging to
   human review.
7. Report the final Commit SHA, test summary, changes and unresolved issues.
   Maintain development setup, test instructions and approved contracts. Create
   user guides, changelogs and release notes only for an explicitly requested
   release.
