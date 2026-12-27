# Orcell MVP Core Language Specification

Phase 1 review draft. This document defines the new language, not the legacy implementation. The architecture and design principles are specified in [architecture.md](architecture.md) and [design-principles.md](design-principles.md).

## Core syntax

One XML file defines exactly one workflow. Element names are case-sensitive. The root is `workflow`, not `wf`. Its name is derived from the filename; its definition identity distinguishes source paths. Runtime instance IDs are separate from source names.

| Element | Parent | Attributes | Content |
| --- | --- | --- | --- |
| `workflow` | document root only | none | input, scope, step, output |
| `scope` | workflow, scope | id (optional) | input, scope, step, output |
| `step` | workflow, scope | id (optional), src (optional) | input and inline function source if src is absent |
| `input` | workflow, scope, step | name (required) | optional JavaScript expression |
| `output` | workflow, scope | name (optional) | JavaScript expression |

Nested workflows, child steps or scopes inside a step, and other core elements or attributes are not supported. An externally invoked workflow is a separate root execution, not an XML child workflow.

User IDs are unique among the direct executable children of their container. Anonymous nodes still execute and receive stable internal identities, but cannot be targeted by user-defined IDs. Input names must be unique within their owner. Output names follow the rules below.

If `id`, `name`, or `src` is present, its value must not be empty or whitespace-only. A missing `id` remains valid. A missing output `name` still declares an anonymous output. An output with an explicit empty or whitespace-only `name` is not anonymous. No other character restrictions are defined for these attributes in this phase.

Core workflow XML does not support `DOCTYPE`. Processing instructions are not supported, except for the XML declaration. XML comments are legal. Comments are not function source or expression source.

Physical ordering of input and output elements relative to executable children does not change their phase. Direct executable children retain their relative XML order.

## Input and output expressions

Input and output contents are single JavaScript expressions, commonly written in CDATA. There are no `from`, `value`, or `expression` attributes and no separate expression DSL.

Source existence is determined only from text and CDATA owned by the element. Empty or whitespace-only text and CDATA do not count as source. Comments do not count as source. Input child content does not count as step inline source. A blank input expression is treated as caller-provided input. A blank output expression is invalid. A step with no `src` and only blank inline source is invalid. A step with a valid `src` and only blank inline source is valid. Source presence checks must not trim or rewrite the original source text.

Expressions may call functions, construct objects and arrays, use IIFEs, and return promises (including async IIFEs). The evaluator awaits the result. Top-level statements and function bodies are not expressions. CDATA does not change JavaScript semantics; XML escaping applies to ordinary XML text. Expressions are executable JavaScript, not a security sandbox.

```xml
<input name="count"><![CDATA[2 + 3]]></input>
<output><![CDATA[(() => ({ total: nodes.calculate }))()]]></output>
```

The supported reference namespaces are `input.name` and `nodes.id` (including subsequent JavaScript property access). An expression uses the applicable container's data environment, not a step's local variables. An unavailable node result is not a valid input dependency. The language does not expose the internal mutable runtime context via these names.

### Input timing

- Workflow input is resolved in its own root container at entry, using the external caller's arguments.
- Scope input is evaluated in the parent container immediately before each invocation; its resolved arguments are transferred to a new child context.
- Step input is evaluated in the current container immediately before each execution and passed as an ordinary input object to its function.
- Input declarations are processed in declaration order. Workflow inputs are written into the workflow context as each one completes, so a later workflow input expression may read an earlier bound input. A later input is not available until it has been bound.
- Scope and step input expressions are evaluated in declaration order against the source container context. Newly prepared values are not written back to that source context and are not an implicit data source for sibling input expressions.
- An explicitly supplied invocation argument takes precedence over the corresponding declared expression. When an own property is supplied for that name, the declared expression is not evaluated. A supplied `undefined` own property still counts as provided data. Presence is not determined by truthiness, and prototype-inherited properties are not treated as supplied arguments.
- A named input with no expression requires the caller to supply it. A supplied name that was not declared is rejected. Duplicate declared input names are rejected. All required argument prevalidation, including missing required inputs, occurs before any input expression is evaluated.
- Caller-supplied arguments are isolated and copied at binding entry. Binding uses that saved argument data and does not depend on later external changes to the original supplied object.
- Data crossing these boundaries is copied using structured-clone-compatible semantics. Live resources, functions, shared memory, and other non-cloneable values are not transferable input or output data. Runtime resources remain with their owners.
- Inputs are evaluated before the executable body regardless of their physical XML position.

### Output timing and shape

Container output expressions are evaluated in the container's own data environment during successful completion, after its managed executable work and retention conditions have settled. A failure does not run the normal output path. Output transfer uses the same data isolation contract as input.

| Declaration | Result |
| --- | --- |
| no output | undefined |
| one unnamed output | the evaluated value directly |
| one or more named outputs | object keyed by the names |
| more than one unnamed output | invalid |
| mix of named and unnamed outputs | invalid |
| duplicate named outputs | invalid |

The output phase is independent of where the output elements appear in the XML.

## Step function

Each step is an ordinary JavaScript function receiving one named input object and returning a value or a promise. The runtime awaits its result. A step does not create a container or a new container context.

A step has either an external module source (`src`) or an inline default-exported function (not both). Imports use original XML-relative resolution for inline source and external module resolution for imported modules. Inline functions are isolated at module scope.

```xml
<step id="calculate">
  <input name="number"><![CDATA[input.number]]></input>
  <![CDATA[
    export default async function (input) {
      return input.number * 2;
    }
  ]]>
</step>
```

A step may explicitly import the Orcell Runtime API to perform controlled scheduling and lifecycle operations. It must not gain implicit access to its parent's raw context by being generated as an enclosing closure.

## Execution

Workflow and scope are the only container boundaries. Direct executable children run sequentially by default. The runtime registers direct child definitions before running their default schedule. It may alter the pending schedule through the Runtime API and invoke registered children explicitly. Explicit invocations have separate task identity and result; they do not overwrite the default result referenced by `nodes.id`.

A scope invocation creates a fresh instance and isolated context. A step invocation creates a task/execution record, not a new container context. Every task is managed even if the launching step does not wait for it. Failure is fail-fast; cancellation and resources are managed by the runtime. See the architecture for these semantics.

## Complete example (calculate.xml)

```xml
<workflow>
  <input name="number"><![CDATA[10]]></input>

  <step id="prepare">
    <input name="number"><![CDATA[input.number]]></input>
    <![CDATA[
      export default function (input) {
        return input.number * 2;
      }
    ]]>
  </step>

  <scope id="process">
    <input name="number"><![CDATA[nodes.prepare]]></input>

    <step id="calculate">
      <input name="number"><![CDATA[input.number]]></input>
      <![CDATA[
        export default function (input) {
          return input.number + 5;
        }
      ]]>
    </step>

    <output><![CDATA[nodes.calculate]]></output>
  </scope>

  <output><![CDATA[nodes.process]]></output>
</workflow>
```

Invoked without an explicit number, the result is `25`.

## Extensions

Only the five specified elements and three attribute names are core syntax. Trigger, parallel, background, await, cancel, conditional control, and similar surface syntax are future macros over the core and runtime operations. A macro must preserve data, scheduling, failure, scope and resource semantics. Retry and recoverable workflow failure are not supported by the MVP. No macro engine or additional core syntax is implemented in Phase 1.

## Deferred interface details

Before the relevant phase, confirm exact ID lexical rules beyond the empty and whitespace-only restriction, and the syntax diagnostics for invalid expressions. These details must not silently create new language features. Package exports and Runtime API signatures are not specified by this document.
