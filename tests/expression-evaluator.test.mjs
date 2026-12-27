import { test } from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../dist/runtime/context.js";
import { evaluateExpression } from "../dist/runtime/expression-evaluator.js";
import {
  bindWorkflowInputs,
  prepareInputs,
  resolveOutputs,
} from "../dist/runtime/input-output.js";

function createDeferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

test("evaluates a synchronous expression", async () => {
  const result = await evaluateExpression(createContext(), () => 2 + 3);
  assert.equal(result, 5);
});

test("evaluates an asynchronous expression", async () => {
  const result = await evaluateExpression(createContext(), async () => 7);
  assert.equal(result, 7);
});

test("awaits promises and async IIFEs", async () => {
  const fromPromise = await evaluateExpression(createContext(), () =>
    Promise.resolve(11),
  );
  const fromAsyncIife = await evaluateExpression(createContext(), () =>
    (async () => 13)(),
  );
  const fromIife = await evaluateExpression(createContext(), () =>
    (() => 17)(),
  );

  assert.equal(fromPromise, 11);
  assert.equal(fromAsyncIife, 13);
  assert.equal(fromIife, 17);
});

test("reads input and nodes from the snapshot", async () => {
  const context = createContext();
  context.setInput("amount", 4);
  context.setNodeResult("previous", 6);

  const result = await evaluateExpression(
    context,
    ({ input, nodes }) => input.amount + nodes.previous,
  );
  assert.equal(result, 10);
});

test("returns undefined from an expression", async () => {
  const result = await evaluateExpression(createContext(), () => undefined);
  assert.equal(result, undefined);
});

test("executes the evaluator exactly once", async () => {
  let calls = 0;
  await evaluateExpression(createContext(), () => {
    calls += 1;
    return calls;
  });
  assert.equal(calls, 1);
});

test("takes a fresh snapshot for each evaluation", async () => {
  const context = createContext();
  context.setInput("n", 1);
  assert.equal(
    await evaluateExpression(context, ({ input }) => input.n),
    1,
  );

  context.setInput("n", 2);
  assert.equal(
    await evaluateExpression(context, ({ input }) => input.n),
    2,
  );
});

test("does not let snapshot mutation affect the original context", async () => {
  const context = createContext();
  context.setInput("data", { n: 1 });

  const result = await evaluateExpression(context, ({ input }) => {
    input.data.n = 9;
    return input.data.n;
  });

  assert.equal(result, 9);
  assert.equal(context.snapshot().input.data.n, 1);
});

test("isolates returned objects from the original reference", async () => {
  const value = { n: 1 };
  const result = await evaluateExpression(createContext(), () => value);
  value.n = 2;
  result.n = 3;

  assert.equal(value.n, 2);
  assert.equal(result.n, 3);
});

test("keeps the evaluation snapshot stable during async waiting", async () => {
  const context = createContext();
  context.setInput("value", 1);
  const gate = createDeferred();

  const pending = evaluateExpression(context, async ({ input }) => {
    await gate.promise;
    return input.value;
  });

  context.setInput("value", 9);
  gate.resolve();

  assert.equal(await pending, 1);
  assert.equal(context.snapshot().input.value, 9);
});

test("propagates synchronous evaluator errors unchanged", async () => {
  const error = new Error("sync evaluation failed");
  await assert.rejects(
    () =>
      evaluateExpression(createContext(), () => {
        throw error;
      }),
    (thrown) => thrown === error,
  );
});

test("propagates promise rejections unchanged", async () => {
  const error = new Error("async evaluation failed");
  await assert.rejects(
    () => evaluateExpression(createContext(), async () => Promise.reject(error)),
    (thrown) => thrown === error,
  );
});

test("rejects non-cloneable evaluation results", async () => {
  await assert.rejects(() =>
    evaluateExpression(createContext(), () => () => {}),
  );
});

test("rejects shared memory evaluation results", async () => {
  await assert.rejects(() =>
    evaluateExpression(createContext(), () => new SharedArrayBuffer(4)),
  );
});

test("does not modify the original context during evaluation", async () => {
  const context = createContext();
  context.setInput("value", { n: 1 });
  context.setNodeResult("calculate", 2);
  const before = context.snapshot();

  await evaluateExpression(context, ({ input, nodes }) => ({
    input: input.value,
    nodes: nodes.calculate,
  }));

  assert.deepEqual(context.snapshot(), before);
});

test("evaluates workflow input expressions through the shared evaluator", async () => {
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [
      { name: "number", evaluate: () => 10 },
      { name: "double", evaluate: ({ input }) => input.number * 2 },
    ],
    {},
  );

  assert.equal(context.snapshot().input.double, 20);
});

test("does not send explicit input values through the expression evaluator", async () => {
  const context = createContext();
  let evaluated = false;

  await bindWorkflowInputs(
    context,
    [
      {
        name: "number",
        evaluate: () => {
          evaluated = true;
          return 10;
        },
      },
    ],
    { number: 7 },
  );

  assert.equal(evaluated, false);
  assert.equal(context.snapshot().input.number, 7);
});

test("evaluates prepared input and output expressions through the shared evaluator", async () => {
  const context = createContext();
  context.setInput("number", 4);
  context.setNodeResult("calculate", 9);

  const prepared = await prepareInputs(
    context,
    [{ name: "number", evaluate: ({ input }) => input.number }],
    {},
  );
  const output = await resolveOutputs(context, [
    { name: "total", evaluate: ({ nodes }) => nodes.calculate },
  ]);

  assert.equal(prepared.number, 4);
  assert.equal(output.total, 9);
});
