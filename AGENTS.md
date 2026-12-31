# Orcell development guidance

1. Implement only the specified Phase.
2. Do not implement a later Phase in advance.
3. Do not change a confirmed public Interface on your own.
4. Do not add architecture abstractions or syntax on your own.
5. Raise unconfirmed design questions before acting.
6. Do not derive new requirements from the old implementation.
7. Follow the official new specification and the current Phase instructions.
8. Run the full test suite after implementation.
9. Wait for human acceptance before creating a Commit.
10. Do not enter the next Phase automatically.
11. Maintain only documents required for development: setup and test commands, specifications, architecture, confirmed decisions, product direction, and active development plans. Keep implementation contracts and tests current; do not duplicate them in user-facing guides.
12. Generate or refresh user documentation, tutorials, API/CLI reference guides, changelogs, and release notes only as part of an explicitly requested release. Do not generate them during ordinary development phases.
