# Orcell direction

Orcell aims to reduce the cost of describing, understanding, debugging and replacing workflow logic. A developer should be able to open one XML file, see the order and data flow, then follow a step into ordinary code. A small team should be able to audit the execution rules even when agents write many of the steps.

The rewrite followed a problem with scope. Engine features and generated code had grown faster than a human could review them. A special language element for each integration would repeat that problem. Keep a small set of composable execution rules, test their boundaries, and make each change understandable in isolation.

## Product decisions

- Start with developers. Standalone CLI and Node library are first-class entry points. A future Vite or Webpack plugin can use the same APIs.
- Work inside ordinary projects. Allow standalone XML for expression-only workflows; Steps use external modules. External libraries follow native module resolution and the user's package manager. A framework-specific manifest, managed installation and deployment environment are unnecessary for this MVP.
- Prefer nearby workflow and step files when they change together. Example layout: `src/orders/workflow.xml`, `src/orders/save.js`, `src/shared/db.js`. This is a convention.
- Treat event history as a debugging interface. Ask which task ran, which inputs were evaluated, which result was published and which failure caused shutdown. Values and console output can include secrets.
- Workflows execute trusted JavaScript in the host process. Data cloning and runtime bindings provide execution semantics, not a security sandbox.

## Two different milestones

**Development automation** succeeds when a phase specification can reach implementation, independent review, a bounded fix loop and human acceptance without manually relaying routine messages. A local agent adapter helps here.

**Compiler self-hosting** succeeds when a bootstrap compiler builds the workflow-based compiler, which rebuilds itself from the same sources, with equivalent artifacts and behavior under documented reproducibility rules. It does not require an AI agent. Running tests via XML alone does not prove self-hosting.

These goals share a preference for explicit inputs, inspectable outputs and a small native kernel. Neither requires restoring the old engine.

## Workflow and agent direction

Programmable agent duties should move into the workflow over time. Flow control, data transfer, validation, retry and recovery should prefer ordinary programs. An LLM should focus on tasks that need reasoning, judgment or generation. The user keeps control of the flow and the ability to replace models. Cost, quality, speed and context continuity are balanced across the whole task. This is design direction. It does not enlarge the core language or runtime.
