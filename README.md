# Orcell

XML workflow compiler and shared Node.js runtime. Development version; user documentation is generated at release time.

## Development

Requires Node.js 22.15+ and pnpm.

```bash
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
pnpm orcell exec examples/sequential/workflow.xml --input '{"number":4}'
```

## Development references

- [Development rules](AGENTS.md)
- [Language specification](docs/language-spec.md)
- [Architecture](docs/architecture.md)
- [Design principles](docs/design-principles.md)
- [Product direction](docs/vision.md)
- [Architecture decisions](docs/decisions/)
