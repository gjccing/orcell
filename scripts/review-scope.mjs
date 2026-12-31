import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { dependencyContract, packageContract, publicDeclarations } from "./check-architecture.mjs";
import { buildGraph, git, moduleOf, relatedTests, readRepository, root, splitPaths } from "./repository-map.mjs";

const unique = values => [...new Set(values)].sort();
const differs = (before, after) => JSON.stringify(before) !== JSON.stringify(after);
const documentation = file => /^(?:docs\/.*|[^/]+)\.md$/.test(file);
const coreContracts = new Set([
  "src/generated-runtime.ts", "src/module-resolution.ts", "src/kernel/bootstrap.ts",
  "src/kernel/container-lifecycle.ts", "src/kernel/context.ts", "src/kernel/cancellation.ts",
  "src/kernel/container-instance.ts", "src/kernel/runtime-binding.ts", "src/kernel/observability.ts",
  "src/kernel/sequential-scheduler.ts", "src/kernel/module-hooks.ts", "scripts/bootstrap.mjs",
]);

function crossLayerEdges(graph, file) {
  const owner = moduleOf(file);
  return unique(graph.edges.filter(edge => edge.file === file && edge.target?.startsWith("src/")
    && moduleOf(edge.target) !== owner).map(edge => edge.target));
}

function apiChanges(base, current, oldManifest, manifest) {
  const before = publicDeclarations(base.files, oldManifest);
  const after = publicDeclarations(current.files, manifest);
  return unique([...before.keys(), ...after.keys()]).filter(file => before.get(file) !== after.get(file));
}

export function classify(base, current, files, missing = [], splitIndex = []) {
  const changed = new Set(files);
  const reasons = new Set();
  const sensitive = new Set();
  let level = 1;
  const escalate = (minimum, reason) => {
    level = Math.max(level, minimum);
    reasons.add(reason);
  };
  const flag = (kind, reason) => {
    sensitive.add(kind);
    escalate(3, reason);
  };

  for (const file of splitIndex.filter(file => !documentation(file))) {
    escalate(3, `Index and worktree both changed; inspect the staged version separately: ${file}`);
  }

  const oldManifest = JSON.parse(base.files.get("package.json") ?? "{}");
  const manifest = JSON.parse(current.files.get("package.json") ?? "{}");
  for (const file of files) {
    if (documentation(file)) continue;
    if (missing.includes(file)) escalate(3, `Deleted or renamed file: ${file}`);
    if (file === "package.json") {
      if (differs(packageContract(oldManifest), packageContract(manifest))) flag("Public API", "Package export or packaging fields changed");
      if (differs(dependencyContract(oldManifest), dependencyContract(manifest))
          || differs(oldManifest.devDependencies, manifest.devDependencies)) flag("Dependency", "Dependency or Node engine metadata changed");
      const other = ({ scripts, devDependencies, ...metadata }) => metadata;
      if (differs(other(oldManifest), other(manifest))) escalate(3, "Package metadata changed");
      escalate(2, "Review package commands and their callers");
    } else if (file === "pnpm-lock.yaml") {
      flag("Dependency", "Lockfile changed");
    } else if (/^src\/language\/(?:syntax|semantics|metadata|model|xml|transform)\.ts$/.test(file)) {
      flag("XML Syntax", `Language contract changed: ${file}`);
    } else if (coreContracts.has(file) || /^src\/.*\.xml$/.test(file) || file.startsWith("bin/")) {
      flag("Architecture", `Core execution, internal workflow or CLI entry changed: ${file}`);
    } else if (file.startsWith("src/")) {
      escalate(2, `Review module behavior: ${moduleOf(file)}`);
    } else if (/^(?:scripts\/.*\.mjs|tests\/fixtures\/.*|examples\/.*)$/.test(file)) {
      escalate(2, `Review tooling or integration behavior: ${file}`);
    } else if (!/^tests\/[^/]+\.(?:test\.mjs|types\.ts)$/.test(file)) {
      escalate(3, `Unclassified path: ${file}`);
    }
    if (file.startsWith("src/") && differs(crossLayerEdges(base, file), crossLayerEdges(current, file))) {
      flag("Architecture", `Cross-layer references changed: ${file}`);
    }
  }
  const touched = current.edges.filter(edge => changed.has(edge.file));
  if (touched.some(edge => edge.file.startsWith("src/") && (!edge.specifier
      || /^\.{1,2}\//.test(edge.specifier) && edge.kind === "module" && !current.files.has(edge.target)))) {
    escalate(3, "Changed source has a computed or unresolved module reference");
  }
  if ([...base.issues, ...current.issues].some(issue => changed.has(issue.file) || issue.file.startsWith("src/"))) {
    escalate(3, "Static analysis reported an error in a changed file or core source");
  }
  let declarationChanges = [];
  if (files.some(file => /^src\/.*\.ts$/.test(file)) || changed.has("tsconfig.json")) {
    try {
      declarationChanges = apiChanges(base, current, oldManifest, manifest);
      if (declarationChanges.length) flag("Public API", "Reachable public declarations changed");
    } catch (error) {
      escalate(3, `Public declaration impact could not be verified: ${error.message}`);
    }
  }
  const graph = { ...current, files: new Map([...base.files, ...current.files]),
    edges: [...base.edges.filter(edge => changed.has(edge.file) || changed.has(edge.target)), ...current.edges] };
  const related = graph.edges.filter(edge => changed.has(edge.file) || changed.has(edge.target));
  const dependencies = unique(related.filter(edge => changed.has(edge.file)).map(edge => edge.target).filter(Boolean));
  const dependents = unique(related.filter(edge => changed.has(edge.target)).map(edge => edge.file));
  const modules = unique([...files, ...dependencies, ...dependents].filter(file => file.startsWith("src/")
    || file.startsWith("bin/")).map(moduleOf));
  const tests = relatedTests(graph, files).filter(file => current.files.has(file));
  if (level === 2 && files.some(file => file.startsWith("src/")) && !tests.some(file => file.endsWith(".test.mjs"))) {
    escalate(3, "No regression test could be associated with the source change");
  }
  const checks = level === 3 ? ["check:architecture", "typecheck", "build", "test:full",
    "Cross-version and packaging acceptance when relevant"]
    : level === 2 ? ["check:architecture", "Relevant regression tests and integration tests", "typecheck for TypeScript changes"]
      : files.every(documentation) ? [] : ["Related tests and typecheck for TypeScript assertions"];
  return { level: `L${level}`, files, modules, dependencies, dependents, tests, sensitive: [...sensitive],
    declarationChanges, reasons: [...reasons], checks,
    limitation: "Static scope is advisory. Computed references, generated code and loader choices may require broader review." };
}

const commit = ref => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();

export function reviewScope(baseRef = "HEAD", headRef) {
  const base = commit(baseRef);
  const head = headRef ? commit(headRef) : undefined;
  const staged = head ? [] : splitPaths(git("diff", "--cached", "--no-renames", "--name-only", "-z", base, "--"));
  const unstaged = head ? new Set() : new Set(splitPaths(git("diff", "--no-renames", "--name-only", "-z", "--")));
  const files = unique([
    ...staged,
    ...splitPaths(git("diff", "--no-renames", "--name-only", "-z", base, ...(head ? [head] : []), "--")),
    ...(!head ? splitPaths(git("ls-files", "--others", "--exclude-standard", "-z")) : []),
  ]);
  const current = readRepository(head);
  const previous = new Map(current);
  const missing = head ? new Set(splitPaths(git("diff", "--no-renames", "--diff-filter=D", "--name-only", "-z", base, head, "--")))
    : new Set(files.filter(file => !existsSync(join(root, file))));
  if (files.length) {
    for (const file of files) previous.delete(file);
    for (const [file, text] of readRepository(base, files.map(file => `:(literal)${file}`))) previous.set(file, text);
  }
  return classify(buildGraph(previous), buildGraph(current), files, [...missing], staged.filter(file => unstaged.has(file)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { base: { type: "string" }, head: { type: "string" } } });
    const report = reviewScope(values.base, values.head);
    // Keep lists on a single line, with ordinary JSON escaping for Git paths.
    console.log("{\n" + Object.entries(report).map(([key, value]) =>
      `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n") + "\n}");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
