import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createContext } from "../dist/runtime/context.js";
import { loadStepFunction } from "../dist/runtime/function-loader.js";
import { prepareInputs } from "../dist/runtime/input-output.js";
import { executeStep } from "../dist/runtime/step-executor.js";

function createDeferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function withTempModule(source, run) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-step-executor-"));
  const file = join(directory, "step.mjs");
  try {
    await writeFile(file, source);
    await run(pathToFileURL(file));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("executes a synchronous step function", async () => {
  const result = await executeStep((input) => input.number * 2, { number: 4 });
  assert.equal(result, 8);
});

test("executes an asynchronous step function", async () => {
  const result = await executeStep(async (input) => input.number + 1, {
    number: 4,
  });
  assert.equal(result, 5);
});

test("awaits a promise return value", async () => {
  const result = await executeStep(() => Promise.resolve(11), {});
  assert.equal(result, 11);
});

test("passes the input object to the step function", async () => {
  const result = await executeStep((input) => input.value, { value: "ok" });
  assert.equal(result, "ok");
});

test("accepts an empty input object", async () => {
  const result = await executeStep((input) => Object.keys(input).length, {});
  assert.equal(result, 0);
});

test("returns undefined from a step function", async () => {
  const result = await executeStep(() => undefined, {});
  assert.equal(result, undefined);
});

test("executes the step function exactly once", async () => {
  let calls = 0;
  await executeStep(() => {
    calls += 1;
    return calls;
  }, {});
  assert.equal(calls, 1);
});

test("does not let step input mutation affect the original input", async () => {
  const input = { data: { n: 1 } };
  await executeStep((received) => {
    received.data.n = 9;
    return received.data.n;
  }, input);
  assert.equal(input.data.n, 1);
});

test("keeps isolated input stable during async waiting", async () => {
  const input = { data: { n: 1 } };
  const gate = createDeferred();

  const pending = executeStep(async (received) => {
    await gate.promise;
    return received.data.n;
  }, input);

  input.data.n = 9;
  gate.resolve();

  assert.equal(await pending, 1);
  assert.equal(input.data.n, 9);
});

test("isolates return values in both directions", async () => {
  const value = { n: 1 };
  const result = await executeStep(() => value, {});
  value.n = 2;
  result.n = 3;

  assert.equal(value.n, 2);
  assert.equal(result.n, 3);
});

test("supports special input property names", async () => {
  const input = Object.create(null);
  Object.defineProperty(input, "__proto__", {
    value: "proto",
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(input, "constructor", {
    value: "ctor",
    enumerable: true,
    writable: true,
    configurable: true,
  });

  const result = await executeStep(
    (received) => ({
      proto: received.__proto__,
      ctor: received.constructor,
    }),
    input,
  );

  assert.equal(result.proto, "proto");
  assert.equal(result.ctor, "ctor");
});

test("preserves explicit undefined input values", async () => {
  const result = await executeStep(
    (input) => ({
      hasValue: Object.hasOwn(input, "value"),
      value: input.value,
    }),
    { value: undefined },
  );

  assert.equal(result.hasValue, true);
  assert.equal(result.value, undefined);
});

test("rejects non-cloneable input before executing the function", async () => {
  let called = false;
  await assert.rejects(() =>
    executeStep(
      () => {
        called = true;
        return 1;
      },
      { bad: () => {} },
    ),
  );
  assert.equal(called, false);
});

test("rejects shared memory input", async () => {
  let called = false;
  await assert.rejects(() =>
    executeStep(
      () => {
        called = true;
        return 1;
      },
      { buffer: new SharedArrayBuffer(4) },
    ),
  );
  assert.equal(called, false);
});

test("rejects a non-cloneable result", async () => {
  await assert.rejects(() => executeStep(() => () => {}, {}));
});

test("rejects a shared memory result", async () => {
  await assert.rejects(() => executeStep(() => new SharedArrayBuffer(4), {}));
});

test("propagates synchronous function errors unchanged", async () => {
  const error = new Error("sync step failed");
  await assert.rejects(
    () =>
      executeStep(() => {
        throw error;
      }, {}),
    (thrown) => thrown === error,
  );
});

test("propagates promise rejections unchanged", async () => {
  const error = new Error("async step failed");
  await assert.rejects(
    () => executeStep(async () => Promise.reject(error), {}),
    (thrown) => thrown === error,
  );
});

test("executes a function loaded by the function loader", async () => {
  await withTempModule(
    "export default function (input) { return input.number * 2; }\n",
    async (moduleUrl) => {
      const step = await loadStepFunction(moduleUrl);
      const result = await executeStep(step, { number: 6 });
      assert.equal(result, 12);
    },
  );
});

test("executes a step with inputs prepared by prepareInputs", async () => {
  const context = createContext();
  context.setInput("number", 5);
  const input = await prepareInputs(
    context,
    [{ name: "number", evaluate: ({ input: values }) => values.number }],
    {},
  );

  const result = await executeStep((received) => received.number + 1, input);
  assert.equal(result, 6);
  assert.equal(context.snapshot().input.number, 5);
});
