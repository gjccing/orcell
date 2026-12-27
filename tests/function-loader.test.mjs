import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  loadStepFunction,
  resolveStepFunction,
} from "../dist/runtime/function-loader.js";

async function withTempModules(writeModules, run) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-function-loader-"));
  try {
    const files = await writeModules(directory);
    await run(directory, files);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("loads a synchronous default-exported function", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "sync-step.mjs");
      await writeFile(
        file,
        "export default function (input) { return input.number * 2; }\n",
      );
      return { file };
    },
    async (_directory, { file }) => {
      const step = await loadStepFunction(pathToFileURL(file));
      assert.equal(typeof step, "function");
      assert.equal(await step({ number: 4 }), 8);
    },
  );
});

test("loads an asynchronous default-exported function", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "async-step.mjs");
      await writeFile(
        file,
        "export default async function (input) { return input.number + 1; }\n",
      );
      return { file };
    },
    async (_directory, { file }) => {
      const step = await loadStepFunction(pathToFileURL(file));
      assert.equal(await step({ number: 4 }), 5);
    },
  );
});

test("resolveStepFunction does not execute the function", () => {
  let called = false;
  const step = resolveStepFunction({
    default() {
      called = true;
      return 1;
    },
  });

  assert.equal(typeof step, "function");
  assert.equal(called, false);
});

test("loadStepFunction does not call the step function", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "uncalled-step.mjs");
      await writeFile(
        file,
        [
          "globalThis.__orcellStepCalled = false;",
          "export default function () {",
          "  globalThis.__orcellStepCalled = true;",
          "  return 1;",
          "}",
          "",
        ].join("\n"),
      );
      return { file };
    },
    async (_directory, { file }) => {
      const step = await loadStepFunction(pathToFileURL(file));
      assert.equal(typeof step, "function");
      assert.equal(globalThis.__orcellStepCalled, false);
    },
  );
});

test("rejects a module without a default export", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "no-default.mjs");
      await writeFile(file, "export const value = 1;\n");
      return { file };
    },
    async (_directory, { file }) => {
      await assert.rejects(() => loadStepFunction(pathToFileURL(file)));
    },
  );
});

test("rejects a non-function default export", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "non-function.mjs");
      await writeFile(file, "export default { value: 1 };\n");
      return { file };
    },
    async (_directory, { file }) => {
      await assert.rejects(() => loadStepFunction(pathToFileURL(file)));
    },
  );
});

test("rejects a missing module", async () => {
  await withTempModules(
    async (directory) => ({ directory }),
    async (directory) => {
      await assert.rejects(() =>
        loadStepFunction(pathToFileURL(join(directory, "missing.mjs"))),
      );
    },
  );
});

test("propagates a module top-level error", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "throws.mjs");
      await writeFile(file, 'throw new Error("module init failed");\n');
      return { file };
    },
    async (_directory, { file }) => {
      await assert.rejects(
        () => loadStepFunction(pathToFileURL(file)),
        /module init failed/,
      );
    },
  );
});

test("allows a module to import another module", async () => {
  await withTempModules(
    async (directory) => {
      await writeFile(
        join(directory, "helper.mjs"),
        "export function double(value) { return value * 2; }\n",
      );
      const file = join(directory, "importing-step.mjs");
      await writeFile(
        file,
        [
          'import { double } from "./helper.mjs";',
          "export default function (input) {",
          "  return double(input.number);",
          "}",
          "",
        ].join("\n"),
      );
      return { file };
    },
    async (_directory, { file }) => {
      const step = await loadStepFunction(pathToFileURL(file));
      assert.equal(await step({ number: 6 }), 12);
    },
  );
});

test("preserves native module cache on repeated loads", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "cached-step.mjs");
      await writeFile(
        file,
        [
          "globalThis.__orcellCacheLoads = (globalThis.__orcellCacheLoads ?? 0) + 1;",
          "export default function () {",
          "  return globalThis.__orcellCacheLoads;",
          "}",
          "",
        ].join("\n"),
      );
      return { file };
    },
    async (_directory, { file }) => {
      globalThis.__orcellCacheLoads = 0;
      const first = await loadStepFunction(pathToFileURL(file));
      const second = await loadStepFunction(pathToFileURL(file));
      assert.equal(first, second);
      assert.equal(await first({}), 1);
      assert.equal(globalThis.__orcellCacheLoads, 1);
    },
  );
});

test("isolates local variables across different modules", async () => {
  await withTempModules(
    async (directory) => {
      const first = join(directory, "first-step.mjs");
      const second = join(directory, "second-step.mjs");
      await writeFile(
        first,
        [
          "let local = 1;",
          "export default function () {",
          "  local += 1;",
          "  return local;",
          "}",
          "",
        ].join("\n"),
      );
      await writeFile(
        second,
        [
          "let local = 10;",
          "export default function () {",
          "  local += 1;",
          "  return local;",
          "}",
          "",
        ].join("\n"),
      );
      return { first, second };
    },
    async (_directory, { first, second }) => {
      const firstStep = await loadStepFunction(pathToFileURL(first));
      const secondStep = await loadStepFunction(pathToFileURL(second));
      assert.equal(await firstStep({}), 2);
      assert.equal(await secondStep({}), 11);
      assert.equal(await firstStep({}), 3);
    },
  );
});

test("loads a file URL with spaces or special filename characters", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "step name #1.mjs");
      await writeFile(
        file,
        "export default function () { return 'special'; }\n",
      );
      return { file };
    },
    async (_directory, { file }) => {
      const step = await loadStepFunction(pathToFileURL(file));
      assert.equal(await step({}), "special");
    },
  );
});

test("rejects an unsupported URL scheme", async () => {
  await assert.rejects(() =>
    loadStepFunction(new URL("https://example.com/step.mjs")),
  );
  await assert.rejects(() =>
    loadStepFunction(new URL("data:text/javascript,export default function(){}")),
  );
});

test("returns a function that matches the StepFunction contract", async () => {
  await withTempModules(
    async (directory) => {
      const file = join(directory, "contract-step.mjs");
      await writeFile(
        file,
        "export default function (input) { return input.value; }\n",
      );
      return { file };
    },
    async (_directory, { file }) => {
      const step = await loadStepFunction(pathToFileURL(file));
      assert.equal(typeof step, "function");
      assert.equal(await Promise.resolve(step({ value: "ok" })), "ok");
    },
  );
});
