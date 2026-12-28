# 002 — Hierarchical isolation (accepted)

Only workflow and scope create containers. Each invocation owns a fresh context. Parent references describe ownership and cannot serve as implicit data lookup. Steps receive prepared inputs. Output expressions use the current container.

Workflow inputs bind in order in the new context. Scope inputs evaluate in the parent before creating the child. Step inputs evaluate in their current owner. Prepared sibling values never become implicit bindings. An explicitly supplied own property, even undefined, overrides its expression. Validate arguments and capture them before asynchronous evaluation.

This allows parallel invocations to be reasoned about independently. Reject shared memory and uncloneable data. Check the cloned value so getter results cannot escape validation. Shared module globals still exist. See [binding tests](../../tests/input-output.test.mjs) and [isolation tests](../../tests/context.test.mjs).
