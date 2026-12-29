# Example development plan

## Manifest

```json
{
  "planId": "example-plan",
  "phases": [
    {
      "phaseId": "example.1",
      "goal": "Add a fixture-backed plan loader and persistent run checkpoint.",
      "scope": "Development helpers, example documents and local tests only.",
      "constraints": "Do not change Orcell core, XML syntax or package exports. Do not grant Git authority from this plan.",
      "acceptance": [
        "A valid plan loads with a stable content hash.",
        "Run state initializes under .workflow/development/{planId}/{runId}/."
      ]
    },
    {
      "phaseId": "example.2",
      "goal": "Keep later controller work outside this example.",
      "scope": "Document the next unused phase only.",
      "constraints": "Do not implement agent invocation, locking or workflow XML in this example.",
      "acceptance": [
        "The example remains a plan document and does not execute a workflow."
      ]
    }
  ]
}
```

## Background

This file shows the shared plan format. Architecture notes and implementation requirements stay in Markdown after the manifest.

## Authorization

The plan text cannot authorize commit, push or any other Git operation. Those actions still need an explicit owner mandate.
