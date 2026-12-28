# 001 — Minimal core (accepted)

Use workflow, scope, step, input and output as the five core execution elements. `description` and `comment` are metadata only: they preserve design intent and do not change execution. Workflow identity comes from the source path. An ordinary step receives one input object and can import runtime functions explicitly.

A separate action tag, dedicated handler and protocol-specific listener would require a second execution model for logic ordinary functions can express. An HTTP handler can be a named step. Setup removes its default schedule, retains a server and invokes the handler for requests. See [the HTTP example](../../examples/http-server/workflow.xml).

For new behavior try composition, then a reusable step, then a future macro. Propose a new primitive only with an example that existing semantics cannot express. A future macro must expand before core validation and preserve source diagnostics. No macro syntax is approved yet.
