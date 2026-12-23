import { fileURLToPath, pathToFileURL } from "node:url";
import type { ContainerNode, ExitNode, GotoNode, InputNode, OutputNode, Step, Workflow } from "../core/types.js";
import { nodeKey } from "../builder/collect.js";
import type { BuildResult } from "../builder/types.js";
import { loggedScope, stableNodeId } from "../events/identity.js";
import type { NodeCatalogEntry } from "../events/types.js";
import type { PreparedEnvironment } from "../resources/types.js";
import { cellReturnPath, resolveReturnPath } from "../runtime/path.js";
import type { GeneratedProgram, ProgramGenerator } from "./types.js";
import { GENERATOR_VERSION, RUNTIME_ABI_VERSION } from "./version.js";

export { GENERATOR_VERSION, RUNTIME_ABI_VERSION };

interface ScheduledNode {
  node: Step | InputNode | GotoNode | ExitNode;
  scopes: readonly string[];
  evalScopes?: readonly string[];
  hiddenReturn?: boolean;
}

interface ContainerBoundary {
  type: "enter" | "leave" | "seal" | "wait" | "repeat" | "activate";
  path: string;
  scopes: readonly string[];
  isolated?: boolean;
  output?: OutputNode;
  trigger?: { type: string; config: Record<string, unknown> };
  schedule?: {
    trigger: { type: string; config: Record<string, unknown> };
    runs: number | "unlimited";
    lifetime?: number;
    timeout?: number;
    isolated?: boolean;
  };
}

type ProgramOp = ScheduledNode | ContainerBoundary;

function isBoundary(op: ProgramOp): op is ContainerBoundary {
  return "type" in op && (op.type === "enter" || op.type === "leave" || op.type === "seal" || op.type === "wait" || op.type === "repeat" || op.type === "activate");
}

function containerPath(scopes: readonly string[]): string {
  return scopes.length === 0 ? "/" : `/${scopes.join("/")}`;
}

function sameScopes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function schedule(
  nodes: readonly ContainerNode[],
  scopes: readonly string[],
  hiddenReturn = false,
  isolated = false,
  output?: OutputNode,
): ProgramOp[] {
  const inputs: ProgramOp[] = [];
  const rest: ProgramOp[] = [];
  const parentScopes = scopes.slice(0, -1);
  for (const node of nodes) {
    if (node.type === "description") continue;
    if (node.type === "input") {
      inputs.push({ node, scopes, hiddenReturn, ...(isolated ? { evalScopes: parentScopes } : {}) });
      continue;
    }
    if (node.type === "scope") {
      const nested = [...scopes, node.name];
      const childHidden = hiddenReturn || node.isolated;
      const path = containerPath(nested);
      rest.push({ type: "enter", path, scopes: nested, isolated: node.isolated });
      rest.push({
        type: "activate",
        path,
        scopes: nested,
        isolated: node.isolated,
        schedule: {
          trigger: { type: node.trigger, config: node.triggerConfig },
          runs: node.runs,
          isolated: node.isolated,
          ...(node.lifetime !== undefined ? { lifetime: node.lifetime } : {}),
          ...(node.timeout !== undefined ? { timeout: node.timeout } : {}),
        },
      });
      rest.push(...schedule(node.nodes, nested, childHidden, node.isolated, node.output));
      rest.push({
        type: "leave",
        path,
        scopes: nested,
        isolated: node.isolated,
      });
      continue;
    }
    rest.push({ node, scopes, hiddenReturn });
  }
  const path = containerPath(scopes);
  return [
    { type: "wait", path, scopes, isolated },
    ...inputs,
    ...(isolated ? [{ type: "seal" as const, path, scopes, isolated: true }] : []),
    ...rest,
    { type: "repeat", path, scopes, isolated, ...(output ? { output } : {}) },
  ];
}

function scheduledNodes(ops: readonly ProgramOp[]): ScheduledNode[] {
  return ops.filter((op): op is ScheduledNode => !isBoundary(op));
}

function insideScope(scopes: readonly string[], boundary: readonly string[]): boolean {
  if (boundary.length === 0) return true;
  return scopes.length >= boundary.length && boundary.every((name, index) => scopes[index] === name);
}

function indexAfterScope(scheduleList: readonly ProgramOp[], from: number, boundary: readonly string[]): number {
  if (boundary.length === 0) return scheduleList.length;
  const path = containerPath(boundary);
  for (let index = from + 1; index < scheduleList.length; index += 1) {
    const op = scheduleList[index];
    if (isBoundary(op) && op.type === "leave" && op.path === path) return index;
    if (!isBoundary(op) && !insideScope(op.scopes, boundary)) return index;
  }
  return scheduleList.length;
}

function moduleUrl(relative: string): string {
  return pathToFileURL(fileURLToPath(new URL(relative, import.meta.url))).href;
}

/** Serialize a value as a JavaScript literal without changing JSON data semantics. */
export function literal(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function comment(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]/g, " ");
}

export function runtimeBootstrapUrl(): string {
  return moduleUrl("../runtime/bootstrap.js");
}

function nodeKind(node: Step | InputNode | GotoNode | ExitNode): string {
  return node.type === "step" ? node.executor : node.type;
}

function catalog(steps: readonly ScheduledNode[]): NodeCatalogEntry[] {
  return steps.map(({ node, scopes }) => {
    const kind = nodeKind(node);
    return {
      nodeId: stableNodeId(node.identity, kind),
      kind,
      scope: loggedScope(scopes),
      ...("name" in node && node.name ? { name: node.name } : {}),
      ...(node.type === "step" ? { cell: node.name } : {}),
    };
  });
}

function nodeMeta(node: { type: string; identity: unknown; name?: string }, scopes: readonly string[], extra: Record<string, unknown> = {}): string {
  return literal({
    kind: node.type === "step" ? (node as Step).executor : node.type,
    identity: node.identity,
    scopes,
    ...(node.name ? { name: node.name } : {}),
    ...extra,
  });
}

/** Lightweight program metadata. It does not generate program source. */
export function describeProgram(workflow: Workflow): {
  sourceMap: GeneratedProgram["sourceMap"];
  nodes: NodeCatalogEntry[];
} {
  const ops = schedule(workflow.root.nodes, [], false, false, workflow.root.output);
  const steps = scheduledNodes(ops);
  return {
    sourceMap: ops.flatMap((entry, pc) => isBoundary(entry) ? [] : [{
      path: entry.node.identity.path,
      line: entry.node.identity.source?.line,
      pc,
    }]),
    nodes: catalog(steps),
  };
}

/** Generate an ESM workflow program with resolved control flow. */
export class JavaScriptProgramGenerator implements ProgramGenerator {
  readonly target = "javascript-esm";
  readonly version = GENERATOR_VERSION;

  generate(input: {
    workflow: Workflow;
    build: BuildResult;
    environment: PreparedEnvironment;
    workflowPath: string;
    version: string | null;
    identity?: string;
  }): GeneratedProgram {
    const ops = schedule(input.workflow.root.nodes, [], false, false, input.workflow.root.output);
    const steps = scheduledNodes(ops);
    const waitPc = new Map<string, number>();
    const afterRepeat = new Map<string, number>();
    ops.forEach((entry, index) => {
      if (isBoundary(entry) && entry.type === "wait") waitPc.set(entry.path, index);
      if (isBoundary(entry) && entry.type === "repeat") afterRepeat.set(entry.path, index + 1);
    });
    const described = describeProgram(input.workflow);
    const targets = new Map<string, { pc: number; scopes: readonly string[] }>();
    ops.forEach((entry, index) => {
      if (!isBoundary(entry) && entry.node.type === "step") {
        targets.set(cellReturnPath(entry.scopes, entry.node.name), { pc: index, scopes: entry.scopes });
      }
    });

    const cases: string[] = [];
    for (let index = 0; index < ops.length; index += 1) {
      const op = ops[index];
      const next = index + 1;
      if (isBoundary(op)) {
        if (op.type === "enter") {
          cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      await runtime.enterContainer(${literal(op.path)}, false);
      pc = ${next};
      break;
    }`);
          continue;
        }
        if (op.type === "activate") {
          cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      await runtime.beginActivation(${literal(op.path)}, ${literal({ path: op.path, ...op.schedule })});
      pc = ${next};
      break;
    }`);
          continue;
        }
        if (op.type === "wait") {
          cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      pc = await runtime.takeInstance(${literal(op.path)}, ${literal(Boolean(op.isolated))}) ? ${next} : ${afterRepeat.get(op.path) ?? next};
      break;
    }`);
          continue;
        }
        if (op.type === "seal") {
          cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      runtime.sealIsolation(${literal(op.path)});
      pc = ${next};
      break;
    }`);
          continue;
        }
        if (op.type === "repeat") {
          const outputArg = op.output ? literal({ expression: op.output.expression, scopes: op.scopes }) : "undefined";
          cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      pc = await runtime.finishInstance(${literal(op.path)}, ${outputArg}, ${literal(Boolean(op.isolated))}) ? ${waitPc.get(op.path) ?? next} : ${next};
      break;
    }`);
          continue;
        }
        cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      await runtime.leaveContainer(${literal(op.path)});
      pc = ${next};
      break;
    }`);
        continue;
      }
      const { node, scopes } = op;
      if (node.type === "input") {
        cases.push(`    case ${index}: { // ${comment(`input ${node.identity.path}${node.identity.source ? ` line ${node.identity.source.line}` : ""}`)}
      await runtime.runNode(${nodeMeta(node, scopes)}, async () => {
        const value = await runtime.evaluate(${literal(node.expression)}, ${literal(op.evalScopes ?? scopes)});
        runtime.wf.recordInput(${literal(node.name)}, value);
        await runtime.recordInput(${literal(node.name)}, value, ${literal(scopes)});
      });
      pc = ${next};
      break;
    }`);
        continue;
      }
      if (node.type === "goto") {
        const targetPath = resolveReturnPath(node.target, scopes);
        const target = targets.get(targetPath);
        if (target === undefined) throw new Error(`Goto target '${node.target}' was not found`);
        if (!sameScopes(target.scopes, scopes) && !(target.scopes.length < scopes.length && target.scopes.every((name, scopeIndex) => name === scopes[scopeIndex]))) {
          throw new Error(`Goto target '${node.target}' is not a direct step of this container or an ancestor`);
        }
        cases.push(`    case ${index}: { // ${comment(`goto ${node.identity.path}${node.identity.source ? ` line ${node.identity.source.line}` : ""}`)}
      let jump = false;
      await runtime.runNode(${nodeMeta(node, scopes)}, async () => {
        const value = await runtime.evaluate(${literal(node.condition)}, ${literal(scopes)});
        if (value === undefined) throw new Error(${literal(`Goto condition returned undefined: ${node.condition}`)});
        jump = Boolean(value);
        await runtime.recordGoto(${literal(node.target)}, jump, value, ${literal(scopes)});
      });
      if (jump) await runtime.unwindContainers(${literal([...target.scopes])});
      pc = jump ? ${target.pc} : ${next};
      break;
    }`);
        continue;
      }
      if (node.type === "exit") {
        const boundary = node.stop === "all" ? [] : scopes;
        const path = containerPath(boundary);
        const repeatTo = ops.findIndex((entry, entryIndex) => entryIndex > index && isBoundary(entry) && entry.type === "repeat" && entry.path === path);
        const leaveTo = repeatTo === -1 ? indexAfterScope(ops, index, boundary) : repeatTo;
        cases.push(`    case ${index}: { // ${comment(`exit ${node.identity.path}${node.identity.source ? ` line ${node.identity.source.line}` : ""}`)}
      await runtime.runNode(${nodeMeta(node, scopes)}, async () => {
        const value = await runtime.evaluate(${literal(node.condition)}, ${literal(scopes)});
        if (value === undefined) throw new Error(${literal(`Exit condition returned undefined: ${node.condition}`)});
        const leave = Boolean(value);
        await runtime.recordExit(${literal(node.stop)}, leave, value, ${literal(scopes)});
        if (leave) runtime.requestStopInstances(${literal(path)});
        if (leave && ${literal(node.stop)} === "all") {
          await runtime.unwindContainers([]);
          completed = false;
          pc = ${ops.length};
        } else {
          pc = leave ? ${leaveTo} : ${next};
        }
      });
      break;
    }`);
        continue;
      }
      const artifact = input.build.code.find((item) => item.key === nodeKey(node.identity) || item.identity.path === node.identity.path);
      const artifactNote = artifact
        ? ` artifact ${input.build.artifacts.find((item) => item.id === artifact.artifactId)?.entryPoint ?? artifact.artifactId}`
        : "";
      cases.push(`    case ${index}: { // ${comment(`${node.executor} ${node.identity.path}${artifactNote}${node.identity.source ? ` line ${node.identity.source.line}` : ""}`)}
      await runtime.runNode(${nodeMeta(node, scopes, { cell: node.name })}, async () => {
        ${op.hiddenReturn ? `await runtime.invokeStep(${literal(node)});` : `result = await runtime.invokeStep(${literal(node)});`}
      });
      pc = ${next};
      break;
    }`);
    }

    const payload = {
      workflow: input.workflowPath,
      cells: steps.length,
      environment: input.environment,
      build: input.build,
      version: input.version,
      programIdentity: input.identity ?? "",
      runtimeAbi: RUNTIME_ABI_VERSION,
      nodes: described.nodes,
    };

    const source = `import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { executeGeneratedProgram } from ${literal(runtimeBootstrapUrl())};

const payload = ${literal(payload)};

async function run(runtime) {
  let result;
  let completed = true;
  await runtime.beginActivation("/", ${literal({
    path: "/",
    trigger: { type: input.workflow.root.trigger, config: input.workflow.root.triggerConfig },
    runs: input.workflow.root.runs,
    isolated: false,
    ...(input.workflow.root.lifetime !== undefined ? { lifetime: input.workflow.root.lifetime } : {}),
    ...(input.workflow.root.timeout !== undefined ? { timeout: input.workflow.root.timeout } : {}),
  })});
  let pc = 0;
  while (pc >= 0 && pc < ${ops.length}) {
    switch (pc) {
${cases.join("\n")}
      default:
        pc = -1;
    }
  }
  if (completed) {
    const scheduled = runtime.lastOutput("/");
    result = scheduled !== undefined ? scheduled : await runtime.finishRootBody(result, undefined);
  }
  return result;
}

export async function execute(args = [], options = {}) {
  return executeGeneratedProgram(payload, args, run, options);
}

function isDirectEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(resolve(entry))).href === import.meta.url;
  } catch {
    return false;
  }
}
if (isDirectEntry()) {
  try {
    const result = await execute(process.argv.slice(2));
    if (result !== undefined) {
      process.stdout.write((typeof result === "string" ? result : JSON.stringify(result, null, 2)) + "\\n");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
`;

    return {
      identity: input.identity ?? "",
      source,
      artifacts: input.build.artifacts.map((artifact) => artifact.entryPoint),
      sourceMap: described.sourceMap,
    };
  }
}
