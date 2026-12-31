import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix as path } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DOMParser } from "@xmldom/xmldom";
import ts from "typescript";

export const root = fileURLToPath(new URL("../", import.meta.url));
const paths = ["src", "bin", "scripts", "tests", "examples", "package.json",
  "pnpm-lock.yaml", "tsconfig.json"];

export function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

export function splitPaths(output) {
  return output.split("\0").filter(Boolean);
}

export function readRepository(ref, scope = paths) {
  if (ref) ref = git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  const files = ref
    ? splitPaths(git("ls-tree", "-rz", "--name-only", ref, "--", ...scope))
    : splitPaths(git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...scope));
  const trackedInputs = /\.(?:[cm]?[jt]s|xml)$|^(?:package\.json|pnpm-lock\.yaml|tsconfig\.json)$/;
  return new Map([...new Set(files)].filter(file => trackedInputs.test(file)).flatMap(file => {
    if (ref) return [[file, git("show", `${ref}:${file}`)]];
    const absolute = path.join(root, file);
    return existsSync(absolute) ? [[file, readFileSync(absolute, "utf8")]] : [];
  }));
}

export function moduleOf(file) {
  const [directory, name] = file.split("/");
  if (directory === "bin" || file === "src/cli.ts") return "cli";
  if (directory === "src") {
    return name.includes(".") ? name.replace(/\.ts$/, "") : name;
  }
  return directory;
}

export function codeReferences(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const references = [];
  const add = (node, kind, position) => references.push({
    kind,
    specifier: node && ts.isStringLiteralLike(node) ? node.text : null,
    line: source.getLineAndCharacterOfPosition(position.getStart(source)).line + 1,
  });
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier, "module", node);
    } else if (ts.isExternalModuleReference(node)
        || ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const argument = ts.isImportTypeNode(node) ? node.argument.literal : node.expression;
      add(argument, "module", node);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ["require", "require.resolve", "import.meta.resolve"].includes(node.expression.getText(source)))) {
      add(node.arguments[0], "module", node);
    } else if (ts.isNewExpression(node) && node.expression.getText(source) === "URL"
        && node.arguments?.[1]?.getText(source) === "import.meta.url"
        && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      add(node.arguments[0], "url", node);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return references;
}

function xmlReferences(text) {
  const document = new DOMParser({ onError(level, message) { throw Error(message); } })
    .parseFromString(text, "application/xml");
  if (document.doctype || document.documentElement?.tagName !== "workflow") {
    throw Error("Expected a workflow document without a DOCTYPE");
  }
  const result = [];
  function visit(node) {
    if (node.tagName === "description" || node.tagName === "comment" && node.getAttribute("disabled") === "true") return;
    if (node.tagName === "step") {
      const specifier = node.getAttribute("src");
      const local = /^(?:\.{1,2}[\\/]|\/|file:)/i.test(specifier ?? "");
      const pathname = /^file:/i.test(specifier ?? "") ? decodeURIComponent(new URL(specifier).pathname) : specifier;
      const kind = local && pathname?.endsWith(".xml") ? "workflow" : "step";
      result.push({ kind, specifier, line: node.lineNumber,
        ...(kind === "step" && { export: node.getAttribute("export") ?? "default" }) });
    }
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 1) visit(child);
    }
  }
  visit(document.documentElement);
  return result;
}

export function publicEntries(manifest) {
  return Object.values(manifest.exports ?? {}).flatMap(entry => {
    const target = typeof entry === "string" ? entry : entry.types ?? entry.import;
    return typeof target === "string" && target.startsWith("./dist/") ? [sourcePath(target.slice(2))] : [];
  });
}

function sourcePath(file) {
  return file.startsWith("dist/")
    ? file.replace(/^dist\//, "src/").replace(/(?:\.d\.ts|\.js)$/, ".ts")
      .replace(/\.(?:gen|child)\.mjs$/, ".xml")
    : file;
}

function resolveReference(file, specifier, files, manifest) {
  if (!specifier) return null;
  if (specifier === manifest.name || specifier.startsWith(manifest.name + "/")) {
    const key = specifier === manifest.name ? "." : "." + specifier.slice(manifest.name.length);
    const entry = manifest.exports?.[key];
    const target = typeof entry === "string" ? entry : entry?.import ?? entry?.types;
    return target ? sourcePath(path.normalize(target)) : specifier;
  }
  if (!/^\.{1,2}\//.test(specifier)) return specifier;
  const normalized = sourcePath(path.join(path.dirname(file), specifier)).replace(/\.(?:gen|child)\.mjs$/, ".xml");
  const candidates = [normalized,
    normalized.replace(/\.js$/, ".ts"), normalized.replace(/\.mjs$/, ".mts"),
    normalized.replace(/\.cjs$/, ".cts")];
  return candidates.find(candidate => files.has(candidate)) ?? normalized;
}

export function buildGraph(files) {
  const manifest = JSON.parse(files.get("package.json") ?? '{"name":"orcell"}');
  const edges = [];
  const issues = [];
  for (const [file, source] of files) {
    if (!/\.(?:[cm]?[jt]s|xml)$/.test(file)) continue;
    try {
      const references = file.endsWith(".xml") ? xmlReferences(source) : codeReferences(file, source);
      for (const reference of references) {
        edges.push({ file, ...reference, target: resolveReference(file, reference.specifier, files, manifest) });
      }
    } catch (error) {
      issues.push({ file, message: error.message });
    }
  }
  return { files, edges, issues };
}

export function reachable(graph, files, reverse = false) {
  const found = new Set(files);
  for (const file of found) {
    for (const edge of graph.edges) {
      const [from, to] = reverse ? [edge.target, edge.file] : [edge.file, edge.target];
      if (file === from && graph.files.has(to)) found.add(to);
    }
  }
  return [...found].sort();
}

const integrationTests = {
  language: ["bootstrap", "composition"],
  kernel: ["runtime-stability", "acceptance"],
  compiler: ["bootstrap", "composition", "data-contracts", "workflow-artifact"],
  observability: ["observability", "bootstrap"],
  cli: ["cli", "cli-runtime", "bootstrap"],
  events: ["observability", "bootstrap"],
  index: ["host", "acceptance", "bootstrap"],
  runtime: ["runtime-control", "runtime-resource", "cancellation"],
  "generated-runtime": ["workflow-generator", "composition", "acceptance"],
  "module-resolution": ["host-loader", "host-project", "module-references"],
  "workflow-run": ["host", "observability", "acceptance"],
};

function testFile(file) {
  return /^tests\/[^/]+\.(?:test\.mjs|types\.ts)$/.test(file);
}

export function relatedTests(graph, files) {
  const names = new Set(files.flatMap(file => integrationTests[moduleOf(file)] ?? []));
  const stems = new Set(files.map(file => path.basename(file).replace(/\.(?:ts|xml|mjs)$/, "")));
  const reverse = new Set(reachable(graph, files, true));
  return [...graph.files.keys()].filter(file => testFile(file)
    && (reverse.has(file) || names.has(path.basename(file, ".test.mjs"))
      || stems.has(path.basename(file).replace(/\.(?:test\.mjs|types\.ts)$/, "")))).sort();
}

export function describe(graph, query, selector) {
  const matches = file => !selector || file === selector || moduleOf(file) === selector;
  const files = [...graph.files.keys()].filter(matches);
  if (selector && !files.length) throw Error(`Unknown file or module: ${selector}`);
  const outgoing = graph.edges.filter(edge => matches(edge.file));
  const incoming = graph.edges.filter(edge => edge.target && matches(edge.target));
  if (query === "deps") return outgoing;
  if (query === "reverse") return incoming;
  if (query === "workflows") return outgoing.filter(edge => edge.kind === "workflow"
    || edge.kind === "url" && edge.target?.endsWith(".xml"));
  if (query === "steps") return outgoing.filter(edge => edge.kind === "step");
  if (query !== "related" || !selector) throw Error("Expected deps, reverse, workflows, steps or related <file|module>");
  const modules = [...new Set([...outgoing, ...incoming].flatMap(({ file, target }) =>
    [file, target].filter(candidate => candidate?.startsWith("src/")).map(moduleOf)))].sort();
  return { files, modules, dependencies: outgoing, dependents: incoming, tests: relatedTests(graph, files) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [query, selector] = process.argv.slice(2);
  try {
    const graph = buildGraph(readRepository());
    const result = describe(graph, query ?? "workflows", selector);
    console.log(JSON.stringify({ result, issues: graph.issues }, null, 2));
    if (graph.issues.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
