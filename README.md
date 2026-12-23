# Orcell

Step-based XML workflow engine and TypeScript CLI.

## Requirements

- Node.js 22+
- pnpm

## Installation

```bash
pnpm install
```

## Build

```bash
pnpm run build
```

Without a global install, run the CLI as `node dist/cli.js`.

## CLI

| Command | Meaning |
| --- | --- |
| `orcell validate <file>` | Validate XML, XSD, and semantics |
| `orcell build <file>` | Prepare, compile, and print the generated program path |
| `orcell exec <file> [arg...]` | Build and execute a workflow file |
| `orcell alias <name> <file>` | Record a workflow name |
| `orcell run <name> [arg...]` | Execute a recorded workflow |
| `orcell status <log-file>` | Replay a run log |

## Example

```bash
pnpm run build
node dist/cli.js exec examples/hello.xml
```

The run prints `Fetched 2 jobs` and a JSON count of `2`.
