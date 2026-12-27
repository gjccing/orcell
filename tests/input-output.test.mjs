import { test } from "node:test";
import assert from "node:assert/strict";
import { createContext } from "../dist/runtime/context.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";
import {
  bindPreparedInputs,
  bindWorkflowInputs,
  prepareInputs,
  resolveOutputs,
} from "../dist/runtime/input-output.js";

test("binds workflow inputs from evaluators", async () => {
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [{ name: "number", evaluate: () => 10 }],
    {},
  );
  assert.equal(context.snapshot().input.number, 10);
});

test("evaluates workflow inputs in declaration order", async () => {
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [
      { name: "number", evaluate: () => 10 },
      { name: "double", evaluate: ({ input }) => input.number * 2 },
    ],
    {},
  );
  const snapshot = context.snapshot().input;
  assert.equal(snapshot.number, 10);
  assert.equal(snapshot.double, 20);
});

test("does not expose later workflow inputs during earlier evaluation", async () => {
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [
      {
        name: "first",
        evaluate: ({ input }) => Object.hasOwn(input, "second"),
      },
      { name: "second", evaluate: () => 2 },
    ],
    {},
  );
  assert.equal(context.snapshot().input.first, false);
  assert.equal(context.snapshot().input.second, 2);
});

test("prepares scope and step inputs from the source context", async () => {
  const source = createContext();
  source.setInput("number", 4);
  source.setNodeResult("prepare", 8);

  const prepared = await prepareInputs(
    source,
    [
      { name: "fromInput", evaluate: ({ input }) => input.number },
      { name: "fromNode", evaluate: ({ nodes }) => nodes.prepare },
    ],
    {},
  );

  assert.equal(prepared.fromInput, 4);
  assert.equal(prepared.fromNode, 8);
});

test("does not write prepared inputs back to the source context", async () => {
  const source = createContext();
  source.setInput("number", 4);
  const before = source.snapshot();

  await prepareInputs(
    source,
    [{ name: "double", evaluate: ({ input }) => input.number * 2 }],
    {},
  );

  assert.deepEqual(source.snapshot(), before);
  assert.equal(Object.hasOwn(source.snapshot().input, "double"), false);
});

test("does not expose sibling prepared inputs during evaluation", async () => {
  const source = createContext();
  source.setInput("number", 4);

  const prepared = await prepareInputs(
    source,
    [
      { name: "first", evaluate: ({ input }) => input.number },
      {
        name: "second",
        evaluate: ({ input }) => Object.hasOwn(input, "first"),
      },
    ],
    {},
  );

  assert.equal(prepared.first, 4);
  assert.equal(prepared.second, false);
});

test("binds prepared inputs into a new context", async () => {
  const parent = createWorkflowInstance("main.xml");
  parent.context.setInput("number", 4);
  const prepared = await prepareInputs(
    parent.context,
    [{ name: "number", evaluate: ({ input }) => input.number }],
    {},
  );

  const scope = createScopeInstance(parent, "process");
  bindPreparedInputs(scope.context, prepared);

  assert.equal(scope.context.snapshot().input.number, 4);
  assert.equal(parent.context.snapshot().input.number, 4);
});

test("lets explicit arguments override input evaluators", async () => {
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

test("treats explicit undefined as a provided input", async () => {
  const context = createContext();
  let evaluated = false;
  await bindWorkflowInputs(
    context,
    [
      {
        name: "value",
        evaluate: () => {
          evaluated = true;
          return "fallback";
        },
      },
    ],
    { value: undefined },
  );

  assert.equal(evaluated, false);
  assert.equal(Object.hasOwn(context.snapshot().input, "value"), true);
  assert.equal(context.snapshot().input.value, undefined);
});

test("keeps falsy explicit arguments", async () => {
  const prepared = await prepareInputs(
    createContext(),
    [
      { name: "zero", evaluate: () => 1 },
      { name: "flag", evaluate: () => true },
      { name: "text", evaluate: () => "fallback" },
      { name: "empty", evaluate: () => "fallback" },
    ],
    { zero: 0, flag: false, text: "", empty: null },
  );

  assert.equal(prepared.zero, 0);
  assert.equal(prepared.flag, false);
  assert.equal(prepared.text, "");
  assert.equal(prepared.empty, null);
});

test("rejects missing required inputs", async () => {
  const context = createContext();
  await assert.rejects(() =>
    bindWorkflowInputs(context, [{ name: "number" }], {}),
  );
  await assert.rejects(() => prepareInputs(context, [{ name: "number" }], {}));
});

test("rejects unknown input names before evaluation", async () => {
  const context = createContext();
  let evaluated = false;
  await assert.rejects(() =>
    bindWorkflowInputs(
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
      { extra: 1 },
    ),
  );
  assert.equal(evaluated, false);
});

test("rejects duplicate input binding names before evaluation", async () => {
  const context = createContext();
  let evaluated = false;
  await assert.rejects(() =>
    prepareInputs(
      context,
      [
        {
          name: "number",
          evaluate: () => {
            evaluated = true;
            return 1;
          },
        },
        { name: "number", evaluate: () => 2 },
      ],
      {},
    ),
  );
  assert.equal(evaluated, false);
});

test("ignores prototype-inherited supplied arguments", async () => {
  const supplied = Object.create({ number: 99 });
  const prepared = await prepareInputs(
    createContext(),
    [{ name: "number", evaluate: () => 10 }],
    supplied,
  );
  assert.equal(prepared.number, 10);
});

test("supports synchronous and asynchronous evaluators", async () => {
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [
      { name: "sync", evaluate: () => 1 },
      { name: "async", evaluate: async () => 2 },
    ],
    {},
  );
  assert.equal(context.snapshot().input.sync, 1);
  assert.equal(context.snapshot().input.async, 2);

  const output = await resolveOutputs(context, [
    { name: "sync", evaluate: ({ input }) => input.sync },
    { name: "async", evaluate: async ({ input }) => input.async },
  ]);
  assert.equal(output.sync, 1);
  assert.equal(output.async, 2);
  assert.equal(Object.getPrototypeOf(output), null);
});

test("propagates evaluator errors", async () => {
  const context = createContext();
  await assert.rejects(
    () =>
      bindWorkflowInputs(
        context,
        [
          {
            name: "value",
            evaluate: () => {
              throw new Error("input failed");
            },
          },
        ],
        {},
      ),
    /input failed/,
  );

  await assert.rejects(
    () =>
      resolveOutputs(context, [
        {
          evaluate: async () => {
            throw new Error("output failed");
          },
        },
      ]),
    /output failed/,
  );
});

test("returns undefined when there are no outputs", async () => {
  const result = await resolveOutputs(createContext(), []);
  assert.equal(result, undefined);
});

test("returns a single anonymous output directly", async () => {
  const context = createContext();
  context.setNodeResult("calculate", 25);
  const result = await resolveOutputs(context, [
    { evaluate: ({ nodes }) => nodes.calculate },
  ]);
  assert.equal(result, 25);
});

test("assembles named outputs into an object", async () => {
  const context = createContext();
  context.setNodeResult("calculate", 25);
  const result = await resolveOutputs(context, [
    { name: "total", evaluate: ({ nodes }) => nodes.calculate },
    { name: "status", evaluate: () => "done" },
  ]);
  assert.equal(result.total, 25);
  assert.equal(result.status, "done");
  assert.equal(Object.getPrototypeOf(result), null);
});

test("rejects illegal output combinations before evaluation", async () => {
  const context = createContext();
  let evaluated = false;
  const evaluate = () => {
    evaluated = true;
    return 1;
  };

  await assert.rejects(() =>
    resolveOutputs(context, [{ evaluate }, { evaluate }]),
  );
  await assert.rejects(() =>
    resolveOutputs(context, [{ evaluate }, { name: "total", evaluate }]),
  );
  await assert.rejects(() =>
    resolveOutputs(context, [
      { name: "total", evaluate },
      { name: "total", evaluate },
    ]),
  );
  assert.equal(evaluated, false);
});

test("evaluates outputs in declaration order", async () => {
  const order = [];
  await resolveOutputs(createContext(), [
    {
      name: "first",
      evaluate: () => {
        order.push("first");
        return 1;
      },
    },
    {
      name: "second",
      evaluate: () => {
        order.push("second");
        return 2;
      },
    },
  ]);
  assert.deepEqual(order, ["first", "second"]);
});

test("does not write output results back to context", async () => {
  const context = createContext();
  context.setInput("value", 1);
  const before = context.snapshot();
  await resolveOutputs(context, [{ name: "value", evaluate: () => 9 }]);
  assert.deepEqual(context.snapshot(), before);
});

test("isolates supplied arguments from prepared inputs", async () => {
  const supplied = { data: { n: 1 } };
  const prepared = await prepareInputs(
    createContext(),
    [{ name: "data" }],
    supplied,
  );
  supplied.data.n = 2;
  prepared.data.n = 3;
  assert.equal(supplied.data.n, 2);
  assert.equal(prepared.data.n, 3);

  const again = await prepareInputs(
    createContext(),
    [{ name: "data" }],
    supplied,
  );
  assert.equal(again.data.n, 2);
});

test("does not give evaluators internal context references", async () => {
  const context = createContext();
  context.setInput("data", { n: 1 });
  await bindWorkflowInputs(
    context,
    [
      {
        name: "copy",
        evaluate: ({ input }) => {
          input.data.n = 9;
          return input.data;
        },
      },
    ],
    {},
  );
  assert.equal(context.snapshot().input.data.n, 1);
  assert.equal(context.snapshot().input.copy.n, 9);
});

test("isolates evaluator results from later context reads", async () => {
  const result = { n: 1 };
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [{ name: "value", evaluate: () => result }],
    {},
  );
  result.n = 2;
  assert.equal(context.snapshot().input.value.n, 1);
});

test("isolates scope inputs from the parent context", async () => {
  const parent = createWorkflowInstance("main.xml");
  parent.context.setInput("data", { n: 1 });
  const prepared = await prepareInputs(
    parent.context,
    [{ name: "data", evaluate: ({ input }) => input.data }],
    {},
  );
  prepared.data.n = 8;

  const scope = createScopeInstance(parent, "process");
  bindPreparedInputs(scope.context, prepared);
  prepared.data.n = 9;
  scope.context.snapshot().input.data.n = 7;

  assert.equal(parent.context.snapshot().input.data.n, 1);
  assert.equal(scope.context.snapshot().input.data.n, 8);
});

test("isolates step inputs from the current context", async () => {
  const context = createContext();
  context.setInput("data", { n: 1 });
  const prepared = await prepareInputs(
    context,
    [{ name: "data", evaluate: ({ input }) => input.data }],
    {},
  );
  prepared.data.n = 4;
  assert.equal(context.snapshot().input.data.n, 1);
});

test("isolates output values from the source context", async () => {
  const context = createContext();
  context.setNodeResult("calculate", { n: 1 });
  const result = await resolveOutputs(context, [
    { evaluate: ({ nodes }) => nodes.calculate },
  ]);
  result.n = 5;
  assert.equal(context.snapshot().nodes.calculate.n, 1);
});

test("stores special property names as own input and output properties", async () => {
  const context = createContext();
  await bindWorkflowInputs(
    context,
    [
      { name: "__proto__", evaluate: () => "proto" },
      { name: "constructor", evaluate: () => "ctor" },
      { name: "toString", evaluate: () => "str" },
    ],
    {},
  );

  const snapshot = context.snapshot().input;
  assert.equal(Object.hasOwn(snapshot, "__proto__"), true);
  assert.equal(snapshot.__proto__, "proto");
  assert.equal(snapshot.constructor, "ctor");
  assert.equal(snapshot.toString, "str");

  const prepared = await prepareInputs(
    createContext(),
    [{ name: "__proto__", evaluate: () => "prepared" }],
    {},
  );
  assert.equal(Object.hasOwn(prepared, "__proto__"), true);
  assert.equal(prepared.__proto__, "prepared");

  const outputs = await resolveOutputs(createContext(), [
    { name: "__proto__", evaluate: () => "out-proto" },
    { name: "constructor", evaluate: () => "out-ctor" },
    { name: "toString", evaluate: () => "out-str" },
  ]);
  assert.equal(Object.hasOwn(outputs, "__proto__"), true);
  assert.equal(outputs.__proto__, "out-proto");
  assert.equal(outputs.constructor, "out-ctor");
  assert.equal(outputs.toString, "out-str");
});

function createDeferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

test("does not evaluate earlier workflow inputs when a later required input is missing", async () => {
  const context = createContext();
  let evaluated = false;

  await assert.rejects(() =>
    bindWorkflowInputs(
      context,
      [
        {
          name: "first",
          evaluate: () => {
            evaluated = true;
            return 1;
          },
        },
        { name: "required" },
      ],
      {},
    ),
  );

  assert.equal(evaluated, false);
});

test("does not evaluate earlier prepared inputs when a later required input is missing", async () => {
  let evaluated = false;

  await assert.rejects(() =>
    prepareInputs(
      createContext(),
      [
        {
          name: "first",
          evaluate: () => {
            evaluated = true;
            return 1;
          },
        },
        { name: "required" },
      ],
      {},
    ),
  );

  assert.equal(evaluated, false);
});

test("keeps workflow context unchanged when argument prevalidation fails", async () => {
  const context = createContext();
  context.setInput("keep", "original");

  await assert.rejects(() =>
    bindWorkflowInputs(
      context,
      [
        { name: "first", evaluate: () => 1 },
        { name: "required" },
      ],
      {},
    ),
  );

  const snapshot = context.snapshot().input;
  assert.equal(snapshot.keep, "original");
  assert.equal(Object.hasOwn(snapshot, "first"), false);
  assert.equal(Object.hasOwn(snapshot, "required"), false);
});

test("still accepts explicit undefined after required-input prevalidation", async () => {
  const context = createContext();
  let evaluated = false;

  await bindWorkflowInputs(
    context,
    [
      {
        name: "value",
        evaluate: () => {
          evaluated = true;
          return "fallback";
        },
      },
      { name: "required" },
    ],
    { value: undefined, required: undefined },
  );

  assert.equal(evaluated, false);
  assert.equal(Object.hasOwn(context.snapshot().input, "value"), true);
  assert.equal(context.snapshot().input.value, undefined);
  assert.equal(Object.hasOwn(context.snapshot().input, "required"), true);
  assert.equal(context.snapshot().input.required, undefined);
});

test("keeps supplied nested values from binding entry during async evaluation", async () => {
  const context = createContext();
  const supplied = { later: { n: 1 } };
  const gate = createDeferred();

  const pending = bindWorkflowInputs(
    context,
    [
      {
        name: "first",
        evaluate: async () => {
          await gate.promise;
          return 1;
        },
      },
      { name: "later" },
    ],
    supplied,
  );

  supplied.later.n = 9;
  gate.resolve();
  await pending;

  assert.equal(context.snapshot().input.later.n, 1);
});

test("keeps a supplied argument after it is deleted during async evaluation", async () => {
  const context = createContext();
  const supplied = { later: 4 };
  const gate = createDeferred();

  const pending = bindWorkflowInputs(
    context,
    [
      {
        name: "first",
        evaluate: async () => {
          await gate.promise;
          return 1;
        },
      },
      { name: "later" },
    ],
    supplied,
  );

  delete supplied.later;
  gate.resolve();
  await pending;

  assert.equal(context.snapshot().input.later, 4);
});

test("ignores properties added to supplied arguments during async evaluation", async () => {
  const context = createContext();
  const supplied = {};
  const gate = createDeferred();
  let laterEvaluated = false;

  const pending = bindWorkflowInputs(
    context,
    [
      {
        name: "first",
        evaluate: async () => {
          await gate.promise;
          return 1;
        },
      },
      {
        name: "later",
        evaluate: () => {
          laterEvaluated = true;
          return 2;
        },
      },
    ],
    supplied,
  );

  supplied.later = 9;
  supplied.extra = 3;
  gate.resolve();
  await pending;

  assert.equal(laterEvaluated, true);
  assert.equal(context.snapshot().input.later, 2);
  assert.equal(Object.hasOwn(context.snapshot().input, "extra"), false);
});

test("rejects non-cloneable supplied data before evaluating other inputs", async () => {
  const context = createContext();
  let evaluated = false;

  await assert.rejects(() =>
    bindWorkflowInputs(
      context,
      [
        {
          name: "first",
          evaluate: () => {
            evaluated = true;
            return 1;
          },
        },
        { name: "bad" },
      ],
      { bad: () => {} },
    ),
  );

  assert.equal(evaluated, false);
  assert.deepEqual(Object.keys(context.snapshot().input), []);
});

test("rejects shared memory and non-cloneable input or output data", async () => {
  const context = createContext();
  const shared = new SharedArrayBuffer(4);

  await assert.rejects(() =>
    bindWorkflowInputs(context, [{ name: "value" }], { value: shared }),
  );
  await assert.rejects(() =>
    prepareInputs(context, [{ name: "value", evaluate: () => shared }], {}),
  );
  await assert.rejects(() =>
    bindWorkflowInputs(context, [{ name: "fn", evaluate: () => () => {} }], {}),
  );
  await assert.rejects(() =>
    resolveOutputs(context, [{ evaluate: () => shared }]),
  );
  await assert.rejects(() =>
    resolveOutputs(context, [{ evaluate: () => () => {} }]),
  );
  assert.deepEqual(Object.keys(context.snapshot().input), []);
});
