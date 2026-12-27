import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateFunctionModules } from "../dist/function-module-generator.js";
import { loadStepFunction } from "../dist/runtime/function-loader.js";
import { parseXml } from "../dist/xml-parse.js";
import { transformWorkflow } from "../dist/model-transform.js";

function inlineStep(id, code) {
  const step = {
    kind: "step",
    inputs: [],
    source: { kind: "inline", code },
  };
  if (id !== undefined) {
    step.id = id;
  }
  return step;
}

function externalStep(id, src) {
  const step = {
    kind: "step",
    inputs: [],
    source: { kind: "external", src },
  };
  if (id !== undefined) {
    step.id = id;
  }
  return step;
}

function scopeNode(id, children) {
  const scope = {
    kind: "scope",
    inputs: [],
    children,
    outputs: [],
  };
  if (id !== undefined) {
    scope.id = id;
  }
  return scope;
}

function workflowNode(sourcePath, children) {
  return {
    kind: "workflow",
    sourcePath,
    inputs: [],
    children,
    outputs: [],
  };
}

function identityKey(path) {
  return JSON.stringify(path);
}

function assertSafeRelativePath(filePath) {
  assert.equal(filePath.startsWith("nodes/"), true);
  assert.equal(filePath.includes("\\"), false);
  assert.equal(filePath.startsWith("/"), false);
  assert.equal(/^[A-Za-z]:/.test(filePath), false);
  const segments = filePath.split("/");
  assert.equal(segments.includes(""), false);
  assert.equal(segments.includes("."), false);
  assert.equal(segments.includes(".."), false);
}

async function withGeneratedModules(plan, run) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-function-modules-"));
  try {
    for (const module of plan.modules) {
      if (module.kind !== "inline") {
        continue;
      }
      const file = join(directory, ...module.filePath.split("/"));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, module.source);
    }
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("generates a single inline step module", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("prepare", "export default function () { return 1; }"),
    ]),
  );

  assert.equal(plan.sourcePath, "calculate.xml");
  assert.equal(plan.modules.length, 1);
  assert.equal(plan.modules[0].kind, "inline");
  assert.deepEqual(plan.modules[0].path, [0]);
  assert.equal(plan.modules[0].id, "prepare");
  assert.equal(plan.modules[0].filePath, "nodes/prepare.mjs");
});

test("generates independent modules for multiple inline steps", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("prepare", "export default function () { return 1; }"),
      inlineStep("finish", "export default function () { return 2; }"),
    ]),
  );

  assert.deepEqual(
    plan.modules.map((module) => module.filePath),
    ["nodes/prepare.mjs", "nodes/finish.mjs"],
  );
  assert.notEqual(plan.modules[0].source, plan.modules[1].source);
});

test("maps nested scopes to hierarchical module paths", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("prepare", "export default function () { return 1; }"),
      scopeNode("process", [
        inlineStep("calculate", "export default function () { return 2; }"),
      ]),
    ]),
  );

  assert.equal(plan.modules[0].filePath, "nodes/prepare.mjs");
  assert.deepEqual(plan.modules[1].path, [1, 0]);
  assert.equal(plan.modules[1].filePath, "nodes/process/calculate.mjs");
});

test("keeps the same step id distinct across scopes", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      scopeNode("left", [
        inlineStep("calculate", "export default function () { return 1; }"),
      ]),
      scopeNode("right", [
        inlineStep("calculate", "export default function () { return 2; }"),
      ]),
    ]),
  );

  assert.equal(plan.modules[0].filePath, "nodes/left/calculate.mjs");
  assert.equal(plan.modules[1].filePath, "nodes/right/calculate.mjs");
  assert.notEqual(identityKey(plan.modules[0].path), identityKey(plan.modules[1].path));
});

test("assigns stable names to anonymous steps and scopes", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(undefined, "export default function () { return 1; }"),
      scopeNode(undefined, [
        inlineStep(undefined, "export default function () { return 2; }"),
      ]),
    ]),
  );

  assert.equal(Object.hasOwn(plan.modules[0], "id"), false);
  assert.equal(Object.hasOwn(plan.modules[1], "id"), false);
  assert.deepEqual(plan.modules[0].path, [0]);
  assert.deepEqual(plan.modules[1].path, [1, 0]);
  assert.equal(plan.modules[0].filePath, "nodes/step-0.mjs");
  assert.equal(plan.modules[1].filePath, "nodes/scope-1/step-0.mjs");
});

test("repeats generation with identical results", () => {
  const workflow = workflowNode("calculate.xml", [
    inlineStep("prepare", "export default function () { return 1; }"),
    scopeNode("process", [
      externalStep("load", "./load.ts"),
      inlineStep(undefined, "export default function () { return 2; }"),
    ]),
  ]);

  assert.deepEqual(
    generateFunctionModules(workflow),
    generateFunctionModules(workflow),
  );
});

test("gives every step a unique internal identity", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("calculate", "export default function () { return 1; }"),
      scopeNode("left", [
        inlineStep("calculate", "export default function () { return 2; }"),
      ]),
      scopeNode("right", [
        inlineStep("calculate", "export default function () { return 3; }"),
      ]),
    ]),
  );

  const keys = plan.modules.map((module) => identityKey(module.path));
  assert.equal(new Set(keys).size, keys.length);
});

test("does not modify the original core model", () => {
  const workflow = workflowNode("calculate.xml", [
    inlineStep("prepare", "export default function () { return 1; }"),
    scopeNode("process", [
      externalStep("load", "./load.mjs"),
    ]),
  ]);
  const before = structuredClone(workflow);

  generateFunctionModules(workflow);
  assert.deepEqual(workflow, before);
});

test("preserves inline source content exactly", () => {
  const xml = `<workflow>
  <step id="prepare">
    <![CDATA[
      // keep this comment
      const label = "prepare";
      export const named = 1;
      import { readFile } from "node:fs/promises";
      export default async function (input) {
        return input;
      }
    ]]>
  </step>
</workflow>`;
  const transformed = transformWorkflow(parseXml(xml), "calculate.xml");
  assert.equal(transformed.ok, true);
  const code = transformed.model.children[0].source.code;
  const plan = generateFunctionModules(transformed.model);

  assert.equal(plan.modules[0].source, code);
  assert.equal(plan.modules[0].source.includes("// keep this comment"), true);
  assert.equal(plan.modules[0].source.includes("export const named = 1;"), true);
  assert.equal(
    plan.modules[0].source.includes('import { readFile } from "node:fs/promises";'),
    true,
  );
});

test("preserves synchronous and asynchronous default exports", async () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(
        "sync",
        "export default function (input) { return input.number * 2; }\n",
      ),
      inlineStep(
        "async",
        "export default async function (input) { return input.number + 1; }\n",
      ),
    ]),
  );

  await withGeneratedModules(plan, async (directory) => {
    const syncStep = await loadStepFunction(
      pathToFileURL(join(directory, "nodes/sync.mjs")),
    );
    const asyncStep = await loadStepFunction(
      pathToFileURL(join(directory, "nodes/async.mjs")),
    );
    assert.equal(await syncStep({ number: 4 }), 8);
    assert.equal(await asyncStep({ number: 4 }), 5);
  });
});

test("isolates identical module-level variable names across modules", async () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(
        "first",
        ["let local = 1;", "export default function () {", "  local += 1;", "  return local;", "}", ""].join("\n"),
      ),
      inlineStep(
        "second",
        ["let local = 10;", "export default function () {", "  local += 1;", "  return local;", "}", ""].join("\n"),
      ),
    ]),
  );

  await withGeneratedModules(plan, async (directory) => {
    const first = await loadStepFunction(
      pathToFileURL(join(directory, "nodes/first.mjs")),
    );
    const second = await loadStepFunction(
      pathToFileURL(join(directory, "nodes/second.mjs")),
    );
    assert.equal(await first({}), 2);
    assert.equal(await second({}), 11);
    assert.equal(await first({}), 3);
  });
});

test("does not generate an inline module for an external step", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      externalStep("load", "./load.ts"),
      inlineStep("prepare", "export default function () { return 1; }"),
    ]),
  );

  assert.equal(plan.modules[0].kind, "external");
  assert.equal(Object.hasOwn(plan.modules[0], "filePath"), false);
  assert.equal(Object.hasOwn(plan.modules[0], "source"), false);
  assert.equal(plan.modules[1].kind, "inline");
});

test("preserves external src and the original workflow source path", () => {
  const plan = generateFunctionModules(
    workflowNode("workflows/calculate.xml", [
      scopeNode("process", [externalStep("load", "../lib/load.ts")]),
    ]),
  );

  assert.equal(plan.sourcePath, "workflows/calculate.xml");
  assert.equal(plan.modules[0].kind, "external");
  assert.equal(plan.modules[0].src, "../lib/load.ts");
  assert.equal(plan.modules[0].sourcePath, "workflows/calculate.xml");
});

test("sanitizes path traversal and special characters", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("../escape", "export default function () { return 1; }"),
      inlineStep("a/b\\c", "export default function () { return 2; }"),
      inlineStep("..", "export default function () { return 3; }"),
      scopeNode("..\\scope", [
        inlineStep("ok", "export default function () { return 4; }"),
      ]),
    ]),
  );

  for (const module of plan.modules) {
    assertSafeRelativePath(module.filePath);
  }
});

test("disambiguates ids that collide after sanitization", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("a/b", "export default function () { return 1; }"),
      inlineStep("a_b", "export default function () { return 2; }"),
    ]),
  );

  assert.notEqual(plan.modules[0].filePath, plan.modules[1].filePath);
  assertSafeRelativePath(plan.modules[0].filePath);
  assertSafeRelativePath(plan.modules[1].filePath);
});

test("disambiguates case-insensitive filename collisions", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("Prepare", "export default function () { return 1; }"),
      inlineStep("prepare", "export default function () { return 2; }"),
    ]),
  );

  assert.notEqual(
    plan.modules[0].filePath.toLowerCase(),
    plan.modules[1].filePath.toLowerCase(),
  );
});

test("disambiguates anonymous names that collide with user ids", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(undefined, "export default function () { return 1; }"),
      inlineStep("step-0", "export default function () { return 2; }"),
    ]),
  );

  assert.equal(plan.modules[0].filePath, "nodes/step-0.mjs");
  assert.notEqual(plan.modules[1].filePath, "nodes/step-0.mjs");
});

test("disambiguates file and directory name collisions", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("calc", "export default function () { return 1; }"),
      scopeNode("calc.mjs", [
        inlineStep("inner", "export default function () { return 2; }"),
      ]),
    ]),
  );

  const fileName = plan.modules[0].filePath.slice("nodes/".length);
  const directoryName = plan.modules[1].filePath.split("/")[1];
  assert.notEqual(fileName.toLowerCase(), directoryName.toLowerCase());
  assertSafeRelativePath(plan.modules[0].filePath);
  assertSafeRelativePath(plan.modules[1].filePath);
});

test("sanitizes Windows reserved filenames", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("CON", "export default function () { return 1; }"),
      inlineStep("nul", "export default function () { return 2; }"),
      inlineStep("COM1", "export default function () { return 3; }"),
    ]),
  );

  for (const module of plan.modules) {
    const stem = module.filePath.slice("nodes/".length, -".mjs".length);
    assert.equal(/^(con|nul|com1)(\.|$)/i.test(stem), false);
    assertSafeRelativePath(module.filePath);
  }
});

test("shortens overly long filename components", () => {
  const longId = `step-${"a".repeat(300)}`;
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(longId, "export default function () { return 1; }"),
      inlineStep(`${longId}-other`, "export default function () { return 2; }"),
    ]),
  );

  for (const module of plan.modules) {
    const component = module.filePath.slice("nodes/".length);
    assert.equal(component.length <= 255, true);
    assertSafeRelativePath(module.filePath);
  }
  assert.notEqual(plan.modules[0].filePath, plan.modules[1].filePath);
});

test("generates an empty plan for a workflow with no steps", () => {
  const plan = generateFunctionModules(
    workflowNode("empty.xml", [scopeNode("process", [])]),
  );

  assert.equal(plan.sourcePath, "empty.xml");
  assert.deepEqual(plan.modules, []);
});

test("does not load or execute user source during generation", () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(
        "prepare",
        'throw new Error("should-not-run");\nexport default function () { return 1; }\n',
      ),
    ]),
  );

  assert.equal(plan.modules[0].kind, "inline");
  assert.equal(
    plan.modules[0].source.startsWith('throw new Error("should-not-run");'),
    true,
  );
});
