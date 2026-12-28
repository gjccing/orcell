# 005 — Execution history (accepted)

A node definition can have many task invocations. Correlate runId, taskId, nodeKey and ownerInstanceId. Keep source identity and parent links. A sibling cancellation must not erase the original failed task or error, even after history eviction.

Distinguish output evaluation, successful container return and publication to nodes. An explicit task can complete successfully with no publication. Keep aggregate counts and active work independently of finished history. Missing terminal events yield unknown on replay.

Logging failures must leave the workflow outcome intact. Deliver isolated snapshots outside task binding. Console and value capture are independent. Avoid storing prompts, raw model output and credentials in ordinary operational logs. The archived v1 format differs from current v2. See [observability tests](../../tests/observability.test.mjs).
