import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { buildGraph, codeReferences, moduleOf, publicEntries, reachable, readRepository, root } from "./repository-map.mjs";

export const baseline = "31585ed667d8cff7f7092adaf1ad14ebf511c1a7";

function coreTags(text) {
  const source = ts.createSourceFile("syntax.ts", text ?? "", ts.ScriptTarget.Latest);
  const declarations = new Map(source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .map(declaration => [declaration.name.getText(source), declaration.initializer]));
  const exported = declarations.get("CORE_ELEMENTS");
  const keys = declarations.get("coreAttributes");
  if (exported?.getText(source).replace(/\s/g, "") !== "newSet(Object.keys(coreAttributes))"
      || !keys || !ts.isObjectLiteralExpression(keys)
      || !keys.properties.every(property => ts.isPropertyAssignment(property)
        && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)))) {
    return ["unrecognized CORE_ELEMENTS declaration"];
  }
  return keys.properties.map(property => property.name.text).sort();
}

function project(files) {
  const sources = new Map([...files].filter(([file]) => /^src\/.*\.ts$/.test(file))
    .map(([file, text]) => [join(root, file), text]));
  const config = ts.parseConfigFileTextToJson("tsconfig.json", files.get("tsconfig.json") ?? "{}");
  const parsed = ts.convertCompilerOptionsFromJson(config.config?.compilerOptions ?? {}, root);
  if (config.error || parsed.errors.length) throw Error("Cannot read TypeScript compiler options");
  const options = { ...parsed.options, declaration: true, emitDeclarationOnly: true, noEmit: false,
    removeComments: true, incremental: false };
  const host = ts.createCompilerHost(options);
  const diskRead = host.readFile;
  const diskExists = host.fileExists;
  const inSource = file => file.startsWith(join(root, "src") + "/");
  host.readFile = file => sources.get(file) ?? (inSource(file) ? undefined : diskRead(file));
  host.fileExists = file => inSource(file) ? sources.has(file) : diskExists(file);
  const program = ts.createProgram([...sources.keys()], options, host);
  const checker = program.getTypeChecker();
  const names = file => {
    const source = program.getSourceFile(join(root, file));
    const symbol = source && checker.getSymbolAtLocation(source);
    if (!symbol) return [];
    return checker.getExportsOfModule(symbol).filter(exported => {
      const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      return target.flags & ts.SymbolFlags.Value && !checker.getTypeOnlyAliasDeclaration(exported);
    }).map(exported => exported.name);
  };
  return { program, names };
}

export function architectureIssues(graph, names) {
  const issues = graph.issues.filter(issue => issue.file.startsWith("src/"))
    .map(({ file, message }) => `${file}: ${message}`);
  const boundary = {
    language: new Set(["kernel", "compiler", "cli", "observability", "runtime", "generated-runtime",
      "index", "events", "workflow-run", "module-resolution"]),
    kernel: new Set(["compiler", "cli"]),
    compiler: new Set(["cli"]),
  };
  const workflowGraph = { ...graph, edges: graph.edges.filter(edge => edge.kind === "workflow") };
  // Literal URLs are descriptive links. Generated CLI fallback is emitted by
  // compiler/steps/artifact.ts, so it is not a compiler module import.
  const staticGraph = { ...graph, edges: graph.edges.filter(edge => edge.kind === "module") };
  for (const edge of graph.edges) {
    const { file, kind, target, specifier, line } = edge;
    if (!file.startsWith("src/")) continue;
    const location = `${file}:${line}`;
    const owner = moduleOf(file);
    if (kind !== "url" && target && (target.startsWith("src/") || target.startsWith("bin/"))
        && boundary[owner]?.has(moduleOf(target))) {
      issues.push(`${location}: ${owner} cannot depend on ${target}`);
    }
    if (kind === "workflow" || kind === "step") {
      if (!/^\.{1,2}\//.test(specifier ?? "") || !target?.startsWith("src/") || !graph.files.has(target)) {
        issues.push(`${location}: missing or non-package ${kind} reference ${JSON.stringify(specifier)}`);
      } else if (kind === "workflow" && reachable(workflowGraph, [target]).includes(file)) {
        issues.push(`${location}: cyclic workflow reference ${specifier}`);
      } else if (kind === "step" && !names(target).includes(edge.export)) {
        issues.push(`${location}: ${target} has no value export ${edge.export}`);
      }
    }
    if (kind === "url" && /\.gen\.mjs$/.test(specifier) && !graph.files.has(target)) {
      issues.push(`${location}: missing source for generated workflow ${specifier}`);
    }
  }
  const kernel = [...graph.files.keys()].filter(file => file.startsWith("src/kernel/"));
  const kernelDependencies = reachable(staticGraph, kernel);
  for (const file of kernelDependencies.filter(file => moduleOf(file) === "cli")) {
    issues.push(`Kernel transitively depends on CLI module ${file}`);
  }
  for (const file of kernelDependencies) {
    for (const edge of staticGraph.edges.filter(edge => edge.file === file)) {
      if (edge.target === "src/language/xml.ts" || /^@xmldom\/xmldom(?:\/|$)/.test(edge.target ?? "")) {
        issues.push(`${file}:${edge.line}: Kernel dependency reaches the XML parser via ${edge.specifier}`);
      }
    }
  }
  const tags = coreTags(graph.files.get("src/language/syntax.ts"));
  const expected = ["input", "output", "scope", "step", "workflow"];
  if (JSON.stringify(tags) !== JSON.stringify(expected)) {
    issues.push(`src/language/syntax.ts: expected core tags ${expected.join(", ")}; found ${tags.join(", ")}`);
  }
  return issues;
}

export function publicDeclarations(files, manifest, { program } = project(files)) {
  const emitted = new Map();
  const emit = program.emit(undefined, (file, text) => emitted.set(relative(root, file), text), undefined, true);
  if (emit.emitSkipped) throw Error("TypeScript skipped public declaration emission");
  const entries = publicEntries(manifest).map(file => file.replace(/^src\//, "dist/").replace(/\.ts$/, ".d.ts"));
  const reachable = new Set(entries);
  for (const file of reachable) {
    const text = emitted.get(file);
    if (!text) throw Error(`Missing public declaration: ${file}`);
    for (const { specifier } of codeReferences(file, text)) {
      if (!specifier?.startsWith(".")) continue;
      const target = join(dirname(file), specifier).replace(/\.js$/, ".d.ts");
      if (emitted.has(target)) reachable.add(target);
    }
  }
  return new Map([...reachable].sort().map(file => [file, emitted.get(file)]));
}

const stableJson = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item, 2);

export const packageContract = manifest => ({ name: manifest.name, exports: manifest.exports, bin: manifest.bin,
  files: manifest.files, type: manifest.type });
export const dependencyContract = manifest => Object.fromEntries(
  ["dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bundledDependencies",
    "bundleDependencies", "overrides", "engines"].map(key => [key, manifest[key]]).concat([["pnpm", manifest.pnpm]]));

function contractFiles(files, manifest, compiler) {
  return new Map([
    ["public-package.json", JSON.stringify(packageContract(manifest), null, 2) + "\n"],
    ["runtime-dependencies.json", stableJson(dependencyContract(manifest)) + "\n"],
    ["pnpm-lock.yaml", files.get("pnpm-lock.yaml") ?? ""],
    ...publicDeclarations(files, manifest, compiler),
  ]);
}

export function contractDiff(before, after) {
  if ([...new Set([...before.keys(), ...after.keys()])].every(file => before.get(file) === after.get(file))) return "";
  const temporary = mkdtempSync(join(tmpdir(), "orcell-contract-"));
  try {
    for (const [name, files] of [["baseline", before], ["current", after]]) {
      mkdirSync(join(temporary, name));
      for (const [file, text] of files) {
        const target = join(temporary, name, file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
    }
    const diff = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", "baseline", "current"],
      { cwd: temporary, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (diff.status !== 1) throw Error(diff.error?.message ?? diff.stderr ?? "Cannot compare architecture contracts");
    return diff.stdout.trimEnd();
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

export function coreLines(files) {
  return [...files].filter(([file]) => file.startsWith("src/")).reduce((count, [, source]) =>
    count + (source.match(/\n/g)?.length ?? 0) + Number(source.length > 0 && !source.endsWith("\n")), 0);
}

function run(ref) {
  const scope = ["src", "package.json", "pnpm-lock.yaml", "tsconfig.json"];
  const before = readRepository(ref, scope);
  const after = readRepository(undefined, scope);
  const compiler = project(after);
  const issues = architectureIssues(buildGraph(after), compiler.names);
  const oldManifest = JSON.parse(before.get("package.json"));
  const manifest = JSON.parse(after.get("package.json"));
  const diff = contractDiff(contractFiles(before, oldManifest), contractFiles(after, manifest, compiler));
  console.log(`Core source lines (src/ TypeScript and XML): ${coreLines(before)} -> ${coreLines(after)}`);
  if (issues.length || diff) {
    console.error([...issues, diff].filter(Boolean).join("\n"));
    if (diff) console.error(`Contract changes against ${ref}. Review the diff and update the comparison baseline when authorized.`);
    process.exitCode = 1;
  } else {
    console.log(`Architecture checks passed against ${ref}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--base")) throw Error("Usage: check:architecture [--base <ref>]");
    run(args[1] ?? baseline);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
