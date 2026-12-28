# Review prompt

Independently review phase <id> against <spec>. Read AGENTS.md and development/roles/reviewer.md. Inspect <base>..<candidate> on <branch> and relevant tests. Previous findings <ids or none>. Implementer reports <checks>. Do not run code or change files.

Return verdict PASS, CHANGES_REQUESTED or BLOCKED, phase and reviewed SHA. For each blocker give location, evidence, impact and acceptance test. Distinguish missing evidence from a proven defect. PASS needs only the verdict and scope. For CHANGES_REQUESTED include one ready-to-send fix prompt.
