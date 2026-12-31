import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  generateExpressionEvaluator,
  generateInputBindings,
  generateOutputBindings,
} from "../dist/compiler/steps/expression-generator.js";
import { createContext } from "../dist/kernel/context.js";
import { evaluateExpression } from "../dist/kernel/expression-evaluator.js";
import {
  bindWorkflowInputs,
  prepareInputs,
  resolveOutputs,
} from "../dist/kernel/input-output.js";

async function withTempModule(source, run) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-expression-generator-"));
  const file = join(directory, "generated.mjs");
  try {
    await writeFile(file, `export default ${source};\n`);
    const loaded = await import(pathToFileURL(file).href);
    await run(loaded.default);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function evaluateGenerated(expression, environment = {}) {
  const source = generateExpressionEvaluator(expression);
  let result;
  await withTempModule(source, async (evaluator) => {
    const context = createContext();
    for (const [name, value] of Object.entries(environment.input ?? {})) {
      context.setInput(name, value);
    }
    for (const [name, value] of Object.entries(environment.nodes ?? {})) {
      context.setNodeResult(name, value);
    }
    result = await evaluateExpression(context, evaluator);
  });
  return result;
}

test("generates a literal expression evaluator", async () => {
  const source = generateExpressionEvaluator("10");
  assert.equal(source.includes("10"), true);
  assert.equal(await evaluateGenerated("10"), 10);
});

test("generates input and nodes reference expressions", async () => {
  assert.equal(
    await evaluateGenerated("input.count + nodes.prepare", {
      input: { count: 4 },
      nodes: { prepare: 6 },
    }),
    10,
  );
});

test("generates object and array expressions", async () => {
  assert.deepEqual(await evaluateGenerated("({ total: 3, items: [1, 2] })"), {
    total: 3,
    items: [1, 2],
  });
  assert.deepEqual(await evaluateGenerated("[1, 2, 3]"), [1, 2, 3]);
});

test("generates function call expressions", async () => {
  assert.equal(await evaluateGenerated("Math.max(2, 9, 4)"), 9);
});

test("generates synchronous and asynchronous IIFEs", async () => {
  assert.equal(await evaluateGenerated("(() => 17)()"), 17);
  assert.equal(await evaluateGenerated("(async () => 19)()"), 19);
});

test("generates promise and await expressions", async () => {
  assert.equal(await evaluateGenerated("Promise.resolve(11)"), 11);
  assert.equal(await evaluateGenerated("await Promise.resolve(13)"), 13);
});

test("preserves multiline expressions and comments", async () => {
  const expression = [
    "input.number // keep the line comment",
    "+ /* keep the block comment */ 1",
  ].join("\n");
  const source = generateExpressionEvaluator(expression);

  assert.equal(source.includes(expression), true);
  assert.equal(source.endsWith("\n)"), true);
  assert.equal(await evaluateGenerated(expression, { input: { number: 4 } }), 5);
});

test("preserves the original expression source", () => {
  const expression = "  input.count + 1  ";
  const source = generateExpressionEvaluator(expression);
  assert.equal(
    source,
    ["async ({ input, nodes }) => (", expression, ")"].join("\n"),
  );
});

test("does not add implicit context or container parameters", () => {
  const source = generateExpressionEvaluator("input.value");
  assert.equal(source.startsWith("async ({ input, nodes }) => ("), true);
  assert.equal(source.includes("container"), false);
  assert.equal(source.includes("context"), false);
});

test("generates required inputs without an expression", async () => {
  const source = generateInputBindings([{ name: "count" }]);
  assert.equal(source.includes("evaluate"), false);
  assert.equal(source.includes("undefined"), false);

  await withTempModule(source, async (bindings) => {
    const context = createContext();
    await bindWorkflowInputs(context, bindings, { count: 7 });
    assert.equal(context.snapshot().input.count, 7);

    await assert.rejects(
      () => bindWorkflowInputs(createContext(), bindings, {}),
      /Missing required input: count/,
    );
  });
});

test("preserves input declaration order", async () => {
  const inputs = [
    { name: "number", expression: "10" },
    { name: "double", expression: "input.number * 2" },
  ];
  const source = generateInputBindings(inputs);
  assert.equal(source.indexOf('"number"') < source.indexOf('"double"'), true);

  await withTempModule(source, async (bindings) => {
    const context = createContext();
    await bindWorkflowInputs(context, bindings, {});
    assert.equal(context.snapshot().input.number, 10);
    assert.equal(context.snapshot().input.double, 20);

    const prepared = await prepareInputs(context, bindings, {});
    assert.equal(prepared.number, 10);
    assert.equal(prepared.double, 20);
  });
});

test("generates named and anonymous outputs", async () => {
  const named = generateOutputBindings([
    { name: "result", expression: "nodes.calculate" },
  ]);
  const anonymous = generateOutputBindings([
    { expression: "nodes.calculate" },
  ]);

  assert.equal(named.includes('"result"'), true);
  assert.equal(anonymous.includes("name:"), false);

  await withTempModule(named, async (bindings) => {
    const context = createContext();
    context.setNodeResult("calculate", 25);
    assert.equal((await resolveOutputs(context, bindings)).result, 25);
  });

  await withTempModule(anonymous, async (bindings) => {
    const context = createContext();
    context.setNodeResult("calculate", 25);
    assert.equal(await resolveOutputs(context, bindings), 25);
  });
});

test("generates empty input and output arrays", async () => {
  assert.equal(generateInputBindings([]), "[]");
  assert.equal(generateOutputBindings([]), "[]");

  await withTempModule("[]", async (bindings) => {
    const context = createContext();
    await bindWorkflowInputs(context, bindings, {});
    assert.deepEqual(
      Object.getOwnPropertyNames(await prepareInputs(context, bindings, {})),
      [],
    );
    assert.equal(await resolveOutputs(context, bindings), undefined);
  });
});

test("serializes special and Unicode input and output names", async () => {
  const inputName = 'count "quoted"\n名稱';
  const outputName = "結果-1";
  const inputSource = generateInputBindings([
    { name: inputName, expression: "3" },
  ]);
  const outputSource = generateOutputBindings([
    { name: outputName, expression: "4" },
  ]);

  assert.equal(inputSource.includes(JSON.stringify(inputName)), true);
  assert.equal(outputSource.includes(JSON.stringify(outputName)), true);

  await withTempModule(inputSource, async (bindings) => {
    const context = createContext();
    await bindWorkflowInputs(context, bindings, {});
    assert.equal(context.snapshot().input[inputName], 3);
  });

  await withTempModule(outputSource, async (bindings) => {
    assert.equal((await resolveOutputs(createContext(), bindings))[outputName], 4);
  });
});

test("rejects blank, incomplete, and statement expressions", () => {
  for (const expression of [
    "",
    "   \n",
    "1 +",
    "const total = 1",
    "return 1",
    "1; 2",
    "if (true) 1",
  ]) {
    assert.throws(() => generateExpressionEvaluator(expression), /Invalid expression/);
  }
});

test("rejects expressions that escape the evaluator boundary", () => {
  for (const expression of [
    "1); process.exit(); (",
    "1)\n|| (2",
    "); globalThis.escaped = true; (",
    "1)",
  ]) {
    assert.throws(() => generateExpressionEvaluator(expression), /Invalid expression/);
  }
});

test("does not execute expressions during generation", () => {
  const marker = { ran: false };
  globalThis.__orcellExpressionGeneratorMarker = marker;
  try {
    const source = generateExpressionEvaluator(
      "globalThis.__orcellExpressionGeneratorMarker.ran = true",
    );
    assert.equal(source.includes("globalThis.__orcellExpressionGeneratorMarker.ran = true"), true);
    assert.equal(marker.ran, false);

    generateInputBindings([
      {
        name: "count",
        expression: "globalThis.__orcellExpressionGeneratorMarker.ran = true",
      },
    ]);
    generateOutputBindings([
      {
        expression: "globalThis.__orcellExpressionGeneratorMarker.ran = true",
      },
    ]);
    assert.equal(marker.ran, false);
  } finally {
    delete globalThis.__orcellExpressionGeneratorMarker;
  }
});

test("does not modify the original core model definitions", () => {
  const inputs = [
    { name: "count", expression: "input.count + 1" },
    { name: "required" },
  ];
  const outputs = [
    { name: "result", expression: "nodes.calculate" },
    { expression: "nodes.total" },
  ];
  const beforeInputs = structuredClone(inputs);
  const beforeOutputs = structuredClone(outputs);

  generateInputBindings(inputs);
  generateOutputBindings(outputs);

  assert.deepEqual(inputs, beforeInputs);
  assert.deepEqual(outputs, beforeOutputs);
});

test("evaluates multiline template literal inputs without rewriting source", async () => {
  const expression = "`first\n  second`";
  const source = generateInputBindings([
    { name: "label", expression },
  ]);

  assert.equal(source.includes(expression), true);

  await withTempModule(source, async (bindings) => {
    const context = createContext();
    await bindWorkflowInputs(context, bindings, {});
    assert.equal(context.snapshot().input.label, "first\n  second");

    const prepared = await prepareInputs(createContext(), bindings, {});
    assert.equal(prepared.label, "first\n  second");
  });
});

test("evaluates multiline template literal outputs without rewriting source", async () => {
  const expression = "`alpha\n  beta`";
  const source = generateOutputBindings([
    { name: "label", expression },
  ]);

  assert.equal(source.includes(expression), true);

  await withTempModule(source, async (bindings) => {
    assert.equal(
      (await resolveOutputs(createContext(), bindings)).label,
      "alpha\n  beta",
    );
  });
});

test("evaluates tagged template literals", async () => {
  assert.equal(
    await evaluateGenerated("String.raw`line-1\\nline-2`"),
    "line-1\\nline-2",
  );
  assert.equal(
    await evaluateGenerated(
      "((strings, value) => strings[0] + value + strings[1])`n=${7}`",
    ),
    "n=7",
  );
});

test("evaluates regular expressions that contain parentheses", async () => {
  assert.equal(await evaluateGenerated("/(a|b)/.exec('b')[1]"), "b");
  assert.equal(await evaluateGenerated("/(foo)/.test('foo')"), true);
});

test("evaluates await expressions through generated bindings", async () => {
  assert.equal(await evaluateGenerated("await Promise.resolve(21)"), 21);

  const inputSource = generateInputBindings([
    { name: "value", expression: "await Promise.resolve(input.base + 1)" },
  ]);
  await withTempModule(inputSource, async (bindings) => {
    const context = createContext();
    context.setInput("base", 8);
    const prepared = await prepareInputs(context, bindings, {});
    assert.equal(prepared.value, 9);
  });

  const outputSource = generateOutputBindings([
    { expression: "await Promise.resolve(nodes.total)" },
  ]);
  await withTempModule(outputSource, async (bindings) => {
    const context = createContext();
    context.setNodeResult("total", 12);
    assert.equal(await resolveOutputs(context, bindings), 12);
  });
});

test("rejects boundary escapes before any evaluation can occur", async () => {
  const expression = "1)\n|| (2";
  assert.throws(
    () => generateExpressionEvaluator(expression),
    /Invalid expression/,
  );
  assert.throws(
    () => generateInputBindings([{ name: "value", expression }]),
    /Invalid expression/,
  );
  assert.throws(
    () => generateOutputBindings([{ expression }]),
    /Invalid expression/,
  );

  assert.equal(await evaluateGenerated("(1) || (2)"), 1);
});

test("repeats generation with identical results", () => {
  const inputs = [
    { name: "count", expression: "input.count + 1" },
    { name: "required" },
  ];
  const outputs = [{ name: "result", expression: "nodes.calculate" }];

  assert.equal(
    generateExpressionEvaluator("input.count + 1"),
    generateExpressionEvaluator("input.count + 1"),
  );
  assert.equal(generateInputBindings(inputs), generateInputBindings(inputs));
  assert.equal(generateOutputBindings(outputs), generateOutputBindings(outputs));
});

test("generated bindings copy only statically accessed fields and preserve result isolation", async t => {
  const context = createContext();
  context.setInput("x", { n: 3 });
  context.setNodeResult("y", 2);
  context.setNodeResult("large", new Uint8Array(1024 * 1024));
  await withTempModule(generateInputBindings([
    { name: "value", expression: "input.x" },
    { name: "sum", expression: "input.x.n + nodes.y" },
    { name: "missing", expression: "nodes.absent" },
  ]), async bindings => {
    const clone = t.mock.method(globalThis, "structuredClone");
    const first = await prepareInputs(context, bindings, {});
    assert.equal(first.sum, 5);
    assert.equal(first.missing, undefined);
    first.value.n = 99;
    assert.equal((await prepareInputs(context, bindings, {})).value.n, 3);
    assert.equal(clone.mock.calls.some(call => call.arguments[0] instanceof Uint8Array), false);
    clone.mock.restore();
  });
});

test("dynamic reads, enumeration and async expressions still get complete stable snapshots", async () => {
  const context = createContext();
  context.setInput("key", "a");
  context.setNodeResult("a", { n: 7 });
  context.setNodeResult("b", 5);
  await withTempModule(generateOutputBindings([
    { expression: "(async () => { await 0; return [Object.keys(nodes), nodes[input.key].n]; })()" },
  ]), async bindings => {
    const result = resolveOutputs(context, bindings);
    context.setNodeResult("a", { n: 8 });
    context.setNodeResult("c", 4);
    assert.deepEqual(await result, [["a", "b"], 7]);
  });
});
