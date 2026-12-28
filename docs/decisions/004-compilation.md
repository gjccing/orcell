# 004 — Compile to native ESM (accepted)

Keep a hierarchical compile-time model. Generate executable JavaScript and use one shared runtime for scheduling and lifecycle. Avoid interpreting the entire model at runtime. Keep build separate from execution.

Use executable child indexes for module paths. An ID is optional metadata, local to a container. ID-based filenames introduced collisions, Unicode normalization and platform-specific naming rules. Preserve expression and step source verbatim, including template literal whitespace. Validate single expressions with Acorn.

Relative imports in inline steps and entry expressions resolve from the XML file. External modules use their own locations. Generated imports of orcell/runtime must share the executing runtime binding. Moving an artifact directory should work with the original runtime and dependencies in place. Artifacts are not standalone bundles.

Evidence: [generation](../../tests/expression-generator.test.mjs), [artifacts](../../tests/workflow-artifact.test.mjs), [host](../../tests/host.test.mjs).
