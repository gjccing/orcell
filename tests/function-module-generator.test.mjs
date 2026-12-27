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
    assert.equal(utf8ByteLength(component) <= 255, true);
    assertSafeRelativePath(module.filePath);
  }
  assert.notEqual(plan.modules[0].filePath, plan.modules[1].filePath);
});

function utf8ByteLength(value) {
  return new TextEncoder().encode(value).length;
}

function pathComponents(filePath) {
  return filePath.split("/");
}

function assertComponentByteLimits(filePath) {
  for (const component of pathComponents(filePath)) {
    assert.equal(utf8ByteLength(component) <= 255, true);
  }
}

function assertWellFormedUnicode(value) {
  assert.equal(value.includes("\uFFFD"), false);
  encodeURIComponent(value);
}

test("generates an empty plan for a workflow with no steps", () => {
  const plan = generateFunctionModules(
    workflowNode("empty.xml", [scopeNode("process", [])]),
  );

  assert.equal(plan.sourcePath, "empty.xml");
  assert.deepEqual(plan.modules, []);
});

test("shortens overly long Chinese ids by UTF-8 bytes", async () => {
  const longId = "步".repeat(120);
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(longId, "export default function () { return 11; }\n"),
      inlineStep(`${longId}二`, "export default function () { return 12; }\n"),
    ]),
  );

  assert.equal(plan.modules[0].id, longId);
  assert.equal(plan.modules[1].id, `${longId}二`);
  assert.notEqual(plan.modules[0].filePath, plan.modules[1].filePath);
  for (const module of plan.modules) {
    assertSafeRelativePath(module.filePath);
    assertComponentByteLimits(module.filePath);
    assertWellFormedUnicode(module.filePath);
  }

  await withGeneratedModules(plan, async (directory) => {
    const first = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[0].filePath.split("/"))),
    );
    const second = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[1].filePath.split("/"))),
    );
    assert.equal(await first({}), 11);
    assert.equal(await second({}), 12);
  });
});

test("shortens overly long emoji ids without breaking code points", async () => {
  const longId = "😀".repeat(80);
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(longId, "export default function () { return 21; }\n"),
      inlineStep(`${longId}😃`, "export default function () { return 22; }\n"),
    ]),
  );

  assert.equal(plan.modules[0].id, longId);
  assert.notEqual(plan.modules[0].filePath, plan.modules[1].filePath);
  for (const module of plan.modules) {
    assertSafeRelativePath(module.filePath);
    assertComponentByteLimits(module.filePath);
    assertWellFormedUnicode(module.filePath);
  }

  await withGeneratedModules(plan, async (directory) => {
    const first = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[0].filePath.split("/"))),
    );
    assert.equal(await first({}), 21);
  });
});

test("disambiguates NFC and NFD equivalent names", async () => {
  const nfc = "café";
  const nfd = "cafe\u0301";
  assert.notEqual(nfc, nfd);
  assert.equal(nfc.normalize("NFC"), nfd.normalize("NFC"));

  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(nfc, "export default function () { return 31; }\n"),
      inlineStep(nfd, "export default function () { return 32; }\n"),
    ]),
  );

  assert.equal(plan.modules[0].id, nfc);
  assert.equal(plan.modules[1].id, nfd);
  assert.notEqual(
    plan.modules[0].filePath.normalize("NFC").toLowerCase(),
    plan.modules[1].filePath.normalize("NFC").toLowerCase(),
  );

  await withGeneratedModules(plan, async (directory) => {
    const first = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[0].filePath.split("/"))),
    );
    const second = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[1].filePath.split("/"))),
    );
    assert.equal(await first({}), 31);
    assert.equal(await second({}), 32);
  });
});

test("disambiguates Unicode case-insensitive filename collisions", async () => {
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep("Äpfel", "export default function () { return 41; }\n"),
      inlineStep("äpfel", "export default function () { return 42; }\n"),
    ]),
  );

  assert.equal(plan.modules[0].id, "Äpfel");
  assert.equal(plan.modules[1].id, "äpfel");
  assert.notEqual(
    plan.modules[0].filePath.normalize("NFC").toLowerCase(),
    plan.modules[1].filePath.normalize("NFC").toLowerCase(),
  );

  await withGeneratedModules(plan, async (directory) => {
    const first = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[0].filePath.split("/"))),
    );
    const second = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[1].filePath.split("/"))),
    );
    assert.equal(await first({}), 41);
    assert.equal(await second({}), 42);
  });
});

test("disambiguates names that collide after Unicode truncation", async () => {
  const prefix = "漢".repeat(90);
  const plan = generateFunctionModules(
    workflowNode("calculate.xml", [
      inlineStep(`${prefix}甲`, "export default function () { return 51; }\n"),
      inlineStep(`${prefix}乙`, "export default function () { return 52; }\n"),
    ]),
  );

  assert.notEqual(plan.modules[0].filePath, plan.modules[1].filePath);
  for (const module of plan.modules) {
    assertComponentByteLimits(module.filePath);
    assertWellFormedUnicode(module.filePath);
  }

  await withGeneratedModules(plan, async (directory) => {
    const first = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[0].filePath.split("/"))),
    );
    const second = await loadStepFunction(
      pathToFileURL(join(directory, ...plan.modules[1].filePath.split("/"))),
    );
    assert.equal(await first({}), 51);
    assert.equal(await second({}), 52);
  });
});

test("sanitizes Windows superscript reserved filenames", async () => {
  const reserved = ["COM¹", "COM²", "COM³", "LPT¹", "LPT²", "LPT³"];
  const plan = generateFunctionModules(
    workflowNode(
      "calculate.xml",
      reserved.map((id, index) =>
        inlineStep(id, `export default function () { return ${60 + index}; }\n`),
      ),
    ),
  );

  for (const [index, module] of plan.modules.entries()) {
    const stem = module.filePath.slice("nodes/".length, -".mjs".length);
    assert.equal(/^(com[¹²³]|lpt[¹²³])(\.|$)/i.test(stem), false);
    assert.equal(module.id, reserved[index]);
    assertSafeRelativePath(module.filePath);
  }

  await withGeneratedModules(plan, async (directory) => {
    for (const [index, module] of plan.modules.entries()) {
      const step = await loadStepFunction(
        pathToFileURL(join(directory, ...module.filePath.split("/"))),
      );
      assert.equal(await step({}), 60 + index);
    }
  });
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
