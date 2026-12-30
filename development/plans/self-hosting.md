# Orcell self-hosting experiment

## Manifest

```json
{
  "planId": "orcell-self-hosting-v1",
  "phases": [
    {
      "phaseId": "selfhost.1",
      "goal": "Build an executable compiler frontend in Orcell XML, using today's working compiler as stage 0.",
      "scope": "Add self-hosting/frontend.xml, small JS step modules, fixture inputs, differential tests and a short inventory of bootstrap dependencies. Extract existing pure functions only where necessary.",
      "constraints": "Keep the current build usable. Show parse, structure validation and transformation as distinct steps. Do not wrap the whole existing frontend or run untrusted workflow code during compilation. Use existing XML syntax and ordinary input/output values.",
      "acceptance": [
        "The local test suite builds and runs the frontend workflow and compares its model and diagnostics with stage 0 on valid and invalid XML.",
        "Cover nested scopes, disabled comments, mixed CDATA, anonymous nodes and malformed XML. Preserve source locations and reconstruct public errors at the host boundary.",
        "Inventory every retained bootstrap responsibility with a reason. Report handwritten runtime, compiler steps, XML and generated code separately."
      ]
    },
    {
      "phaseId": "selfhost.2",
      "goal": "Make XML workflows own the compiler pipeline and produce a usable stage 1 Orcell package.",
      "scope": "Compose the frontend with function module generation, expression generation, entry generation and artifact writing. Add self-hosting/build.xml and a reproducible local build command. Assemble runtime, public host and CLI around the generated compiler.",
      "constraints": "Keep orchestration visible in XML. Extract reusable leaf operations from existing generators. Keep non-cloneable functions, module loaders, signals and open resources inside their owning steps. No opaque call to the old compiler, no copying the seed compiler into the output, no new public syntax or package dependencies.",
      "acceptance": [
        "A clean local build uses stage 0 to compile the compiler workflows and build workflow, preserving a separate stage 0 recovery path.",
        "Stage 1 can validate, build and execute previously unseen workflows through both host and CLI. Verify external and inline steps, relative imports, runtime identity, cancellation and error propagation.",
        "Run stage 1 from a relocated directory without importing the stage 0 build or directly reading its source. Test that a changed compiler workflow affects generated behavior."
      ]
    },
    {
      "phaseId": "selfhost.3",
      "goal": "Prove self-hosting by rebuilding from source with the generated Orcell and verify the fixed point.",
      "scope": "Add a local reproducibility harness and documentation. Run stage 1 on the same compiler and build XML to produce stage 2, then use stage 2 to produce stage 3. Keep each output separate. Move remaining portable orchestration into XML where doing so improves comprehension.",
      "constraints": "No access to stage 0 after stage 1 is prepared. Allow Node, pinned project dependencies and the documented minimal runtime primitives. Do not use the existing TypeScript compiler pipeline as a hidden fallback. Do not replace a known-good build in place.",
      "acceptance": [
        "The normal local test suite exercises a bounded rebuild in an isolated temporary directory without network, provider credentials, Git writes or paid agents. A missing seed after stage 1 must not break the rebuild.",
        "Stage 2 and stage 3 have the same relative file set and content hashes after documented normalization of incidental paths or timestamps only. Fail on semantic differences, missing files or hidden seed imports.",
        "Run differential host, CLI, diagnostics and execution fixtures against both generations. Include a negative control that detects a modified generated module.",
        "Document the single build command, bootstrap dependency graph, residual handwritten code and the secondary source-size metrics defined below, test evidence, limitations and rollback. A reproducibility or compatibility mismatch blocks acceptance."
      ]
    }
  ]
}
```

## Design and boundaries

The product under test is Orcell itself. The development controller is only the experiment driver.
Keep the source of control flow readable from top to bottom. Prefer default sequencing, small named scopes and explicit data passing. Keep JS for leaf computations and host operations. Each retained native primitive needs a concrete justification such as starting a generated entry, managing task lifetimes or interacting with Node. Compiling a wrapper around the old compiler does not qualify.

Preserve the five core elements, metadata, public API, CLI, logging, isolation and failure semantics. Keep existing tests and the development controller intact. Do not change this plan during a run. The package may depend on the pinned toolchain to transpile native leaves. Never require a previous generation at runtime.


## Secondary evaluation metric — core source size

Functional correctness, compatibility, independent self-rebuild and the fixed-point checks remain the primary success criteria. Prefer the smallest maintainable implementation that satisfies them; reducing line count is not an independent reason to remove behavior, weaken checks, obscure control flow or add a dependency.

- Baseline at `7bdeb50594df7e26a272a80d3a5d591acfcc0c8c`: **5,363 physical source lines** (32 TypeScript files in `src/` plus `bin/orcell.mjs`). This includes 2,811 runtime/host primitives and observability lines, 261 host/CLI lines, and 2,291 compiler lines.
- Target: keep the total handwritten production implementation (runtime, host/CLI, compiler steps, XML workflows and production build/assembly logic) at or below the baseline where practical. Up to 10% growth (approximately 5,900 lines) is an acceptable secondary target; above this, explain the additional responsibilities and alternatives, and surface the trade-off for the owner's final acceptance. Exceeding the target is not by itself a correctness failure.
- Use the same reproducible physical-line count throughout, including comments and blank lines (UTF-8 source split into lines). Measure at the end of each phase and in the final reproducibility report: runtime/primitive lines, host/CLI lines, compiler leaf/code-generation lines, workflow XML lines, total active handwritten lines, and absolute/percentage delta against the baseline. Count shared source once.
- Report the retained stage-0-only seed, generated artifacts, and new test/reproducibility harness separately; exclude them, the development controller, documentation, dependency/vendor files and build caches from the active production total. Do not hide active compiler work in an excluded helper, generated template, duplicate bootstrap or dependency. Any code needed to produce or run the final self-hosted package counts as active production source unless it is exclusively the retained seed or verification harness.

The cloud developer writes code and tests only. The local controller runs checks. The reviewer reads the supplied diff statically. No autonomous expansion of budget, privileges, syntax or scope. Escalate a genuine contract conflict to the owner. Do not publish to npm, merge to main or alter the development controller. This plan grants no Git authority.
