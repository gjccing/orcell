# Development plan contract

A development plan is one Markdown file. It is a Development Workflow business contract, not an Orcell Core or general workflow specification. The caller supplies the plan path. Shared workflow, adapters, roles, templates and recovery read that file. The plan describes work. It does not grant Git authority or enlarge an earlier owner authorization.

## Manifest position

The loader requires exactly one line that is exactly `## Manifest`. The next non-empty line must be a ` ```json ` fence. The loader reads until the closing fence and parses that body with `JSON.parse`. Later Markdown is background, architecture decisions and implementation notes. The controller supplies only the active manifest entry to each role, together with all prose outside the manifest and recorded owner answers; the original whole-file hash continues to bind the run.

## Manifest fields

```json
{
  "planId": "example-plan",
  "phases": [
    {
      "phaseId": "example.1",
      "goal": "State the observable result.",
      "scope": "Name the allowed work.",
      "constraints": "Name the limits.",
      "acceptance": ["Name one acceptance check."]
    }
  ]
}
```

`planId` and each `phaseId` must be a safe identifier: letters, digits, `.`, `_` or `-`, starting with a letter or digit, and never `.`, `..` or a path. Phase IDs must be unique. `phases` must be a non-empty ordered array. Extra manifest or phase fields are illegal.

The content hash is the SHA-256 of the exact plan file text. A later run must not reuse progress after that hash changes.

See [plans/example.md](plans/example.md).
