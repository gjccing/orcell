# Orcell MVP Core Language Specification

Phase 1 review draft. This document defines the new language, not the legacy implementation. The architecture and design principles are specified in [architecture.md](architecture.md) and [design-principles.md](design-principles.md).

## Core syntax

One XML file defines exactly one workflow. Element names are case-sensitive. The root is `workflow`, not `wf`. Its name is derived from the filename; its definition identity distinguishes source paths. Runtime instance IDs are separate from source names.

The language has five core execution elements and two metadata elements.

| Element | Parent | Attributes | Content |
| --- | --- | --- | --- |
| `workflow` | document root only | none | input, scope, step, output, description |
| `scope` | workflow, scope | id (optional) | input, scope, step, output, description |
| `step` | workflow, scope | id (optional), src (required), export (modules only, optional) | input |
| `input` | workflow, scope, step | name (required), schema (optional) | optional JavaScript expression |
| `output` | workflow, scope | name (optional), schema (optional) | JavaScript expression |
| `description` | logical child of workflow or scope | none | text, CDATA, XML comments |
| `comment` | any element content except the document root | text (required), type (optional), disabled (optional) | transparent wrapper around parent content; `disabled="true"` omits inner content from execution |

Nested workflows, child steps or scopes inside a step, and other core elements or attributes are not supported. A step may reference a separate workflow document. Calling the library from JavaScript still starts an independent root run.

User IDs are unique among the direct executable children of their container. Anonymous nodes still execute and receive stable internal identities, but cannot be targeted by user-defined IDs. Input names must be unique within their owner. Output names follow the rules below.

If `id`, `name`, `export`, `schema`, or `src` is present, its value must not be empty or whitespace-only. A missing `id` remains valid. A missing output `name` still declares an anonymous output. An output with an explicit empty or whitespace-only `name` is not anonymous. No other character restrictions are defined for these attributes in this phase.

Core workflow XML does not support `DOCTYPE`. Processing instructions are not supported, except for the XML declaration and processing instructions inside Disabled Content. XML comments are legal. XML comments are not expression source.

Physical ordering of input and output elements relative to executable children does not change their phase. Direct executable children retain their relative XML order.

## Metadata

`description` and `comment` record design intent. They do not create executable nodes, evaluate JavaScript, or change workflow execution.

### description

```xml
<description>
  此流程負責處理訂單。
</description>
```

`description` accepts no attributes. It may appear only as a logical child of `workflow` or `scope`. A container may contain more than one `description`. Content may include text, CDATA and XML comments. The original text and whitespace are preserved. `description` is not JavaScript source.

### comment

```xml
<comment type="intent" text="避免重複扣款">
  <step id="check" src="./check.mjs" />
</comment>
```

`text` is required and must not be empty or whitespace-only. `type` is optional; when present it must be a non-empty, non-whitespace string and is not limited to an enumeration. `disabled` is optional; when present it must be exactly `true` or `false`. The default is `false`, which keeps the existing wrapper behavior. No other attributes are accepted. Empty `comment` tags are legal. `comment` elements may nest. A `comment` may appear in any element content position, including inside any existing tag at any nesting depth. It cannot replace the `workflow` root. `comment-start` and `comment-end` are not supported.

`comment` is a transparent metadata wrapper. After the opening and closing tags are removed, the inner content is treated as direct content of the original parent. Validation and transformation share that expansion.

When `disabled="true"`, the comment ignores all inner content. That Disabled Content must still be XML well-formed. Inner structure and expressions are not validated. Processing instructions inside Disabled Content skip Orcell syntax validation. Disabled Content does not enter the Executable Model, generate code, register nodes, or execute. Metadata keeps the explanatory `text` and the full XML structure of Disabled Content, including attributes, nested elements, text, CDATA, XML comments, processing instructions, and source locations, using the existing XML model. After Disabled Content is removed, the remaining valid structure must still pass validation. An inner `comment` with `disabled="false"` cannot re-enable content inside an outer `disabled="true"` comment. Processing instructions outside Disabled Content, and document-level `DOCTYPE`, keep the existing rejection rules.

```xml
<workflow>
  <comment text="處理訂單">
    <step id="a" src="./a.mjs" />
    <step id="b" src="./b.mjs" />
  </comment>
</workflow>
```

This has the same execution semantics as:

```xml
<workflow>
  <step id="a" src="./a.mjs" />
  <step id="b" src="./b.mjs" />
</workflow>
```

A `comment` may wrap part of an input/output expression. After expansion, the source is concatenated in document order with no extra whitespace, newlines or separators, and without trimming or reformatting:

```xml
<input name="price"><![CDATA[input.price]]><comment
  text="九折優惠"><![CDATA[ * 0.9]]></comment></input>
```

The restored expression is `input.price * 0.9`. XML comments keep their existing ignore semantics. Tag-like text inside CDATA remains ordinary text.

Existing structural rules still apply after expansion, including duplicate IDs and names, illegal parent/child relationships, nested workflows, forbidden step text or CDATA, missing `src`, unknown elements or attributes, `DOCTYPE` and processing instructions. `comment` cannot be used to bypass those rules, except that Disabled Content is omitted before those checks. Original source locations are preserved.

## Data contracts

An input or output may declare `schema="./request.schema.json"`. Each declaration
validates its own value against a local JSON Schema Draft 2020-12 document.
Explicit relative paths resolve against the logical absolute XML source path,
including when it is a symlink. Absolute paths and local file URLs are supported.
Validation and build check active schemas. The `$ref` and `$dynamicRef` keywords
resolve within the same document and must target a schema position, such as a
subschema under `$defs`. Annotation and literal values cannot be reference
targets. Artifacts carry their prepared contracts. Cross-document references
are unsupported.

A supplied input overrides its expression. Otherwise the expression runs first.
Validation precedes binding a workflow input, entering a scope or calling a step.
Each output is checked after evaluation and before its container publishes a result.
Required and unknown input checks precede expression evaluation. Schema failures
use the ordinary failure and cleanup path.

Contracted values must be JSON data. Validation preserves the value, its types
and its properties. Defaults and formats are annotations. Inputs and outputs
without contracts keep their structured-clone data semantics.

## Input and output expressions

Input and output contents are single JavaScript expressions, commonly written in CDATA. There are no `from`, `value`, or `expression` attributes and no separate expression DSL.

Source existence is determined only from text and CDATA owned by the element after `comment` wrappers are expanded. Empty or whitespace-only text and CDATA do not count as source. XML comments do not count as source. A blank input expression is treated as caller-provided input. A blank output expression is invalid. Source presence checks must not trim or rewrite the original source text.

Expressions may call functions, construct objects and arrays, use IIFEs, and return promises (including async IIFEs). The evaluator awaits the result. Top-level statements and function bodies are not expressions. CDATA does not change JavaScript semantics; XML escaping applies to ordinary XML text. Expressions are executable JavaScript, not a security sandbox.

```xml
<input name="count"><![CDATA[2 + 3]]></input>
<output><![CDATA[(() => ({ total: nodes.calculate }))()]]></output>
```

The supported reference namespaces are `input.name` and `nodes.id` (including subsequent JavaScript property access). An expression uses the applicable container's data environment, not a step's local variables. An unavailable node result is not a valid input dependency. The language does not expose the internal mutable runtime context via these names.

### Input timing

- Workflow input is resolved in its own container at entry, using the caller's arguments.
- Scope input is evaluated in the parent container immediately before each invocation; its resolved arguments are transferred to a new child context.
- Step input is evaluated in the current container immediately before each execution and passed as an ordinary input object to its function or referenced workflow.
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

## Step sources

A module step calls an ordinary JavaScript function with one named input object and awaits its result in the owning container.

A workflow step is a task of its owner. Each invocation passes the prepared step inputs as supplied arguments to a fresh workflow instance. Its defaults bind in the child context, which cannot implicitly access caller inputs, node results or runtime bindings. The child output is the task result. Only default execution publishes a named result in the parent. Explicit calls return results through `wait(taskId)` and may run concurrently.

A step requires a non-blank `src`. An explicit relative path (`./` or `../`), absolute path or file URL ending in `.xml` references a workflow. File URLs use the decoded pathname. A workflow reference forbids `export`. Bare specifiers, including names ending in `.xml`, retain module resolution.

For a module step, optional `export` selects one literal own name from the native module namespace and defaults to `default`. No property traversal, expression evaluation, class instantiation, argument adaptation or extra CommonJS export inference occurs. Missing or non-callable targets fail at execution.

Its logical children may contain `input` elements, XML comments and formatting whitespace only. Direct text other than whitespace and direct CDATA are invalid, including inside enabled `comment` wrappers. Disabled comments retain their full XML content without validation or execution.

The logical absolute XML path supplies the parent directory for relative modules, expression imports, package resolution and nested workflow references. This applies equally to entry and referenced workflows reached through symlinks. Explicit filesystem paths (`./`, `../`, absolute) preserve literal filename characters. File URLs, bare packages, subpaths, package imports and `node:` built-ins use Node.js resolution and host conditions. **Compatibility change:** a bare filename such as `echo.mjs` denotes a package. Use `./echo.mjs` for a sibling file. There is no fallback. Imports inside a Step resolve from that module. External modules are loaded at execution, not validated or copied during build. Module state and caching follow native ESM semantics.

```xml
<step id="calculate" src="./double.mjs">
  <input name="number"><![CDATA[input.number]]></input>
</step>
```

```js
// double.mjs
export default async function (input) {
  return input.number * 2;
}
```

A step may explicitly import the Orcell Runtime API to perform controlled scheduling and lifecycle operations. It must not gain implicit access to its parent's raw context through its module reference.

## Execution

Workflow and scope are the only container boundaries. Direct executable children run sequentially by default. The runtime registers direct child definitions before running their default schedule. It may alter the pending schedule through the Runtime API and invoke registered children explicitly. Explicit invocations have separate task identity and result; they do not overwrite the default result referenced by `nodes.id`.

Each scope or referenced workflow invocation creates a fresh instance and isolated context. Each step invocation creates a task in the calling container. Every task is managed even if the launching step does not wait for it. Failure is fail-fast; cancellation and resources are managed by the runtime. See the architecture for these semantics.

## Complete example (calculate.xml)

```xml
<workflow>
  <input name="number"><![CDATA[10]]></input>

  <step id="prepare" src="./double.mjs">
    <input name="number"><![CDATA[input.number]]></input>
  </step>

  <scope id="process">
    <input name="number"><![CDATA[nodes.prepare]]></input>

    <step id="calculate" src="./add-five.mjs">
      <input name="number"><![CDATA[input.number]]></input>
    </step>

    <output><![CDATA[nodes.calculate]]></output>
  </scope>

  <output><![CDATA[nodes.process]]></output>
</workflow>
```

With the following modules, the result without an explicit number is `25`.

```js
// double.mjs
export default input => input.number * 2;
```

```js
// add-five.mjs
export default input => input.number + 5;
```

## Extensions

The five core execution elements are `workflow`, `scope`, `step`, `input` and `output`. The two metadata elements are `description` and `comment`. Trigger, parallel, background, await, cancel, conditional control, and similar surface syntax are future macros over the core and runtime operations. A macro must preserve data, scheduling, failure, scope and resource semantics. Retry and recoverable workflow failure are not supported by the MVP. No macro engine is implemented in Phase 1.

## Deferred interface details

Before the relevant phase, confirm exact ID lexical rules beyond the empty and whitespace-only restriction, and the syntax diagnostics for invalid expressions. These details must not silently create new language features. Package exports and Runtime API signatures are not specified by this document.
