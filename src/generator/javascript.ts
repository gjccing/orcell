import { fileURLToPath, pathToFileURL } from "node:url";
import { walkWorkflowContainers } from "../core/container.js";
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
  type: "enter" | "leave" | "seal";
  path: string;
  scopes: readonly string[];
  isolated?: boolean;
  output?: OutputNode;
  trigger?: { type: string; config: Record<string, unknown> };
}

type ProgramOp = ScheduledNode | ContainerBoundary;

function isBoundary(op: ProgramOp): op is ContainerBoundary {
  return "type" in op && (op.type === "enter" || op.type === "leave" || op.type === "seal");
}

function containerPath(scopes: readonly string[]): string {
  return scopes.length === 0 ? "/" : `/${scopes.join("/")}`;
}

function sameScopes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function schedule(nodes: readonly ContainerNode[], scopes: readonly string[], hiddenReturn = false): ProgramOp[] {
  const inputs: ProgramOp[] = [];
  const rest: ProgramOp[] = [];
  for (const node of nodes) {
    if (node.type === "description") continue;
    if (node.type === "input") {
      inputs.push({ node, scopes, hiddenReturn });
      continue;
    }
    if (node.type === "scope") {
      const nested = [...scopes, node.name];
      const childHidden = hiddenReturn || node.isolated;
      const child = schedule(node.nodes, nested, childHidden);
      rest.push({ type: "enter", path: containerPath(nested), scopes: nested, isolated: node.isolated });
      if (node.isolated) {
        const ownInputs: ProgramOp[] = [];
        const childRest: ProgramOp[] = [];
        for (const op of child) {
          if (!isBoundary(op) && op.node.type === "input" && sameScopes(op.scopes, nested)) {
            ownInputs.push({ ...op, evalScopes: scopes });
          } else {
            childRest.push(op);
          }
        }
        rest.push(...ownInputs);
        rest.push({ type: "seal", path: containerPath(nested), scopes: nested, isolated: true });
        rest.push(...childRest);
      } else {
        rest.push(...child);
      }
      rest.push({
        type: "leave",
        path: containerPath(nested),
        scopes: nested,
        isolated: node.isolated,
        ...(node.output ? { output: node.output } : {}),
      });
      continue;
    }
    rest.push({ node, scopes, hiddenReturn });
  }
  return [...inputs, ...rest];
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
  const ops = schedule(workflow.root.nodes, []);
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
    const ops = schedule(input.workflow.root.nodes, []);
    const triggers = new Map<string, { type: string; config: Record<string, unknown> }>();
    walkWorkflowContainers(input.workflow, ({ container }) => {
      triggers.set(container.identity.path, { type: container.trigger, config: container.triggerConfig });
    });
    for (const op of ops) {
      if (isBoundary(op) && op.type === "enter") op.trigger = triggers.get(op.path);
    }
    const steps = scheduledNodes(ops);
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
      await runtime.enterContainer(${literal(op.path)}, ${literal(Boolean(op.isolated))});
      await runtime.startContainerTrigger(${literal(op.path)}, ${literal(op.trigger ?? { type: "immediate", config: {} })});
      pc = ${next};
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
        const outputArg = op.output ? literal({ expression: op.output.expression, scopes: op.scopes }) : "undefined";
        cases.push(`    case ${index}: { // ${comment(`${op.type} ${op.path}`)}
      await runtime.completeContainer(${literal(op.path)}, ${outputArg}, ${literal(Boolean(op.isolated))});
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
        const leaveTo = indexAfterScope(ops, index, boundary);
        cases.push(`    case ${index}: { // ${comment(`exit ${node.identity.path}${node.identity.source ? ` line ${node.identity.source.line}` : ""}`)}
      await runtime.runNode(${nodeMeta(node, scopes)}, async () => {
        const value = await runtime.evaluate(${literal(node.condition)}, ${literal(scopes)});
        if (value === undefined) throw new Error(${literal(`Exit condition returned undefined: ${node.condition}`)});
        const leave = Boolean(value);
        await runtime.recordExit(${literal(node.stop)}, leave, value, ${literal(scopes)});
        pc = leave ? ${leaveTo} : ${next};
        if (leave && ${literal(node.stop)} === "all") completed = false;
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
  await runtime.startContainerTrigger("/", ${literal({
    type: input.workflow.root.trigger,
    config: input.workflow.root.triggerConfig,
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
    result = await runtime.finishRootBody(result, ${input.workflow.root.output ? literal({ expression: input.workflow.root.output.expression, scopes: [] }) : "undefined"});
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
