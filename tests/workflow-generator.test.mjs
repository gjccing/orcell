import { after, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { generateWorkflow } from "../dist/compiler/steps/workflow-generator.js";
import { parseXml } from "../dist/language/xml.js";
import { transformWorkflow } from "../dist/language/transform.js";
import { CancellationError } from "../dist/kernel/cancellation.js";

const RUNTIME_SPECIFIER =
  new URL("../dist/generated-runtime.js", import.meta.url).href;
const PUBLIC_RUNTIME_SPECIFIER =
  new URL("../dist/runtime.js", import.meta.url).href;

const fixtureDirectory = mkdtempSync(join(tmpdir(), "orcell-workflow-steps-"));
after(() => rmSync(fixtureDirectory, { recursive: true, force: true }));
let fixtureSequence = 0;
function fixtureStep(id, code, inputs = []) {
  const path = join(fixtureDirectory, `step-${++fixtureSequence}.mjs`);
  writeFileSync(path, code);
  return externalStep(id, pathToFileURL(path).href, inputs);
}

function externalStep(id, src, inputs = []) {
  const step = {
    kind: "step",
    inputs,
    source: { kind: "external", src },
  };
  if (id !== undefined) {
    step.id = id;
  }
  return step;
}

function scopeNode(id, children, inputs = [], outputs = []) {
  const scope = {
    kind: "scope",
    inputs,
    children,
    outputs,
  };
  if (id !== undefined) {
    scope.id = id;
  }
  return scope;
}

function workflowNode(sourcePath, children, inputs = [], outputs = []) {
  return {
    kind: "workflow",
    sourcePath,
    inputs,
    children,
    outputs,
  };
}

function input(name, expression) {
  const definition = { name };
  if (expression !== undefined) {
    definition.expression = expression;
  }
  return definition;
}

function output(expression, name) {
  const definition = { expression };
  if (name !== undefined) {
    definition.name = name;
  }
  return definition;
}

function runtimeImport() {
  return `import { getSignal, invoke, retain, unschedule, wait } from ${JSON.stringify(PUBLIC_RUNTIME_SPECIFIER)};`;
}

function createDeferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function withGeneratedWorkflow(workflow, run, externals = {}) {
  const directory = await mkdtemp(join(tmpdir(), "orcell-workflow-generator-"));
  try {
    const externalUrls = {};
    for (const [src, source] of Object.entries(externals)) {
      const file = join(directory, "external", src.replace(/^\.\//, ""));
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, source);
      externalUrls[src] = pathToFileURL(file).href;
    }

    const generated = generateWorkflow(workflow, {
      runtimeModuleSpecifier: RUNTIME_SPECIFIER,
      resolveExternalStepModule(reference) {
        if (reference.src.startsWith("file:")) return reference.src;
        const href = externalUrls[reference.src];
        if (href === undefined) {
          throw new Error(`Missing external module for ${reference.src}`);
        }
        return href;
      },
    });

    const entry = join(directory, "entry.mjs");
    await writeFile(entry, generated.entrySource);

    const loaded = await import(pathToFileURL(entry).href);
    await run(loaded.default, generated, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("runs a workflow with no steps", async () => {
  await withGeneratedWorkflow(
    workflowNode("empty.xml", [], [input("value", "4")], [output("input.value")]),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 4);
    },
  );
});

test("runs a workflow with a single step", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "single.xml",
      [
        fixtureStep(
          "prepare",
          "export default function () { return 7; }",
        ),
      ],
      [],
      [output("nodes.prepare")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 7);
    },
  );
});

test("runs multiple sequential steps", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "sequence.xml",
      [
        fixtureStep("first", "export default function () { return 2; }"),
        fixtureStep(
          "second",
          "export default function (input) { return input.value + 3; }",
          [input("value", "nodes.first")],
        ),
      ],
      [],
      [output("nodes.second")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 5);
    },
  );
});

test("applies workflow input defaults and overrides", async () => {
  const workflow = workflowNode(
    "inputs.xml",
    [],
    [input("number", "10")],
    [output("input.number")],
  );

  await withGeneratedWorkflow(workflow, async (runWorkflow) => {
    assert.equal(await runWorkflow(), 10);
    assert.equal(await runWorkflow({ number: 3 }), 3);
  });
});

test("rejects a missing required workflow input", async () => {
  await withGeneratedWorkflow(
    workflowNode("required.xml", [], [input("number")], [output("input.number")]),
    async (runWorkflow) => {
      await assert.rejects(() => runWorkflow(), /Missing required input: number/);
    },
  );
});

test("lets a step read input and nodes", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "refs.xml",
      [
        fixtureStep("prepare", "export default function () { return 4; }"),
        fixtureStep(
          "calculate",
          "export default function (input) { return input.base + input.extra; }",
          [input("base", "nodes.prepare"), input("extra", "input.bonus")],
        ),
      ],
      [input("bonus", "2")],
      [output("nodes.calculate")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 6);
    },
  );
});

test("returns named and anonymous workflow outputs", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "named.xml",
      [fixtureStep("prepare", "export default function () { return 8; }")],
      [],
      [output("nodes.prepare", "result")],
    ),
    async (runWorkflow) => {
      assert.equal((await runWorkflow()).result, 8);
    },
  );

  await withGeneratedWorkflow(
    workflowNode(
      "anonymous.xml",
      [fixtureStep("prepare", "export default function () { return 9; }")],
      [],
      [output("nodes.prepare")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 9);
    },
  );
});

test("runs nested scopes", async () => {
  const prepare = fixtureStep("prepare", "export default input => input.number * 2;");
  const calculate = fixtureStep("calculate", "export default input => input.number + 5;");
  const transformed = transformWorkflow(
    parseXml(`<workflow>
      <input name="number"><![CDATA[10]]></input>
      <step id="prepare" src="${prepare.source.src}">
        <input name="number"><![CDATA[input.number]]></input>
      </step>
      <scope id="process">
        <input name="number"><![CDATA[nodes.prepare]]></input>
        <step id="calculate" src="${calculate.source.src}">
          <input name="number"><![CDATA[input.number]]></input>
        </step>
        <output><![CDATA[nodes.calculate]]></output>
      </scope>
      <output><![CDATA[nodes.process]]></output>
    </workflow>`),
    "calculate.xml",
  );
  assert.equal(transformed.ok, true);

  await withGeneratedWorkflow(transformed.model, async (runWorkflow) => {
    assert.equal(await runWorkflow(), 25);
  });
});

test("evaluates scope inputs in the parent context", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "scope-input.xml",
      [
        fixtureStep("prepare", "export default function () { return 11; }"),
        scopeNode(
          "process",
          [
            fixtureStep(
              "calculate",
              "export default function (input) { return input.number; }",
              [input("number", "input.number")],
            ),
          ],
          [input("number", "nodes.prepare")],
          [output("nodes.calculate")],
        ),
      ],
      [],
      [output("nodes.process")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 11);
    },
  );
});

test("evaluates scope outputs in the child context", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "scope-output.xml",
      [
        scopeNode(
          "process",
          [fixtureStep("calculate", "export default function () { return 13; }")],
          [],
          [output("nodes.calculate")],
        ),
      ],
      [],
      [output("nodes.process")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 13);
    },
  );
});

test("isolates repeated and concurrent scope invocations", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "scope-isolation.xml",
      [
        fixtureStep(
          "start",
          `${runtimeImport()}
export default async function () {
  unschedule("process");
  const first = invoke("process", { n: 1 });
  const second = invoke("process", { n: 2 });
  return [await wait(first), await wait(second)];
}`,
        ),
        scopeNode(
          "process",
          [
            fixtureStep(
              "calculate",
              `export default async function (input) {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return input.n;
}`,
              [input("n", "input.n")],
            ),
          ],
          [input("n")],
          [output("nodes.calculate")],
        ),
      ],
      [],
      [output("nodes.start")],
    ),
    async (runWorkflow) => {
      assert.deepEqual(await runWorkflow(), [1, 2]);
      assert.deepEqual(await runWorkflow(), [1, 2]);
    },
  );
});

test("keeps default and explicit task results distinct", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "task-results.xml",
      [
        fixtureStep(
          "start",
          `${runtimeImport()}
export default async function () {
  const taskId = invoke("calculate", { n: 5 });
  return wait(taskId);
}`,
        ),
        fixtureStep(
          "calculate",
          "export default function (input) { return input.n; }",
          [input("n", "1")],
        ),
      ],
      [],
      [output("[nodes.start, nodes.calculate]")],
    ),
    async (runWorkflow) => {
      assert.deepEqual(await runWorkflow(), [5, 1]);
    },
  );
});

test("composes invoke, wait, and unschedule", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "control.xml",
      [
        fixtureStep(
          "start",
          `${runtimeImport()}
export default async function () {
  unschedule("later");
  const taskId = invoke("later");
  return wait(taskId);
}`,
        ),
        fixtureStep("later", "export default function () { return 17; }"),
      ],
      [],
      [output("nodes.start")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 17);
    },
  );
});

test("lets a step function use the public runtime API", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "runtime-api.xml",
      [
        fixtureStep(
          "start",
          `${runtimeImport()}
export default function () {
  return invoke("finish");
}`,
        ),
        fixtureStep("finish", "export default function () { return 19; }"),
        fixtureStep(
          "collect",
          `${runtimeImport()}
export default function (input) {
  return wait(input.taskId);
}`,
          [input("taskId", "nodes.start")],
        ),
      ],
      [],
      [output("nodes.collect")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 19);
    },
  );
});

test("propagates a step failure", async () => {
  const failure = new Error("step failed");
  globalThis.__orcellWorkflowFailure = failure;
  try {
    await withGeneratedWorkflow(
      workflowNode("step-failure.xml", [
        fixtureStep(
          "prepare",
          "export default function () { throw globalThis.__orcellWorkflowFailure; }",
        ),
      ]),
      async (runWorkflow) => {
        await assert.rejects(() => runWorkflow(), (error) => error === failure);
      },
    );
  } finally {
    delete globalThis.__orcellWorkflowFailure;
  }
});

test("propagates a child scope failure", async () => {
  const failure = new Error("scope failed");
  globalThis.__orcellWorkflowFailure = failure;
  try {
    await withGeneratedWorkflow(
      workflowNode("scope-failure.xml", [
        scopeNode("process", [
          fixtureStep(
            "calculate",
            "export default function () { throw globalThis.__orcellWorkflowFailure; }",
          ),
        ]),
      ]),
      async (runWorkflow) => {
        await assert.rejects(() => runWorkflow(), (error) => error === failure);
      },
    );
  } finally {
    delete globalThis.__orcellWorkflowFailure;
  }
});

test("propagates external cancellation", async () => {
  const started = createDeferred();
  globalThis.__orcellWorkflowStarted = started;
  try {
    await withGeneratedWorkflow(
      workflowNode("cancel.xml", [
        fixtureStep(
          "prepare",
          `${runtimeImport()}
export default async function () {
  const signal = getSignal();
  globalThis.__orcellWorkflowStarted.resolve();
  await new Promise((_, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason);
    });
  });
}`,
        ),
      ]),
      async (runWorkflow) => {
        const controller = new AbortController();
        const running = runWorkflow({}, { signal: controller.signal });
        await started.promise;
        controller.abort("stop");
        await assert.rejects(running, (error) => error instanceof CancellationError);
      },
    );
  } finally {
    delete globalThis.__orcellWorkflowStarted;
  }
});

test("does not execute a step function cancelled during input preparation", async () => {
  const started = createDeferred();
  const gate = createDeferred();
  globalThis.__orcellPrepareStarted = started;
  globalThis.__orcellPrepareGate = gate;
  globalThis.__orcellStepExecuted = false;
  try {
    await withGeneratedWorkflow(
      workflowNode("cancel-prepare.xml", [
        fixtureStep(
          "prepare",
          `export default function () {
  globalThis.__orcellStepExecuted = true;
  return 1;
}`,
          [
            input(
              "value",
              "(() => { globalThis.__orcellPrepareStarted.resolve(); return globalThis.__orcellPrepareGate.promise; })()",
            ),
          ],
        ),
      ]),
      async (runWorkflow) => {
        const controller = new AbortController();
        const running = runWorkflow({}, { signal: controller.signal });
        await started.promise;
        controller.abort("stop");
        gate.resolve(1);
        await assert.rejects(running, (error) => error instanceof CancellationError);
        assert.equal(globalThis.__orcellStepExecuted, false);
      },
    );
  } finally {
    delete globalThis.__orcellPrepareStarted;
    delete globalThis.__orcellPrepareGate;
    delete globalThis.__orcellStepExecuted;
  }
});

test("does not execute a step function cancelled during module loading", async () => {
  const started = createDeferred();
  const gate = createDeferred();
  globalThis.__orcellLoadStarted = started;
  globalThis.__orcellLoadGate = gate;
  globalThis.__orcellStepExecuted = false;
  try {
    await withGeneratedWorkflow(
      workflowNode("cancel-load.xml", [
        fixtureStep(
          "prepare",
          `globalThis.__orcellLoadStarted.resolve();
await globalThis.__orcellLoadGate.promise;
export default function () {
  globalThis.__orcellStepExecuted = true;
  return 1;
}`,
        ),
      ]),
      async (runWorkflow) => {
        const controller = new AbortController();
        const running = runWorkflow({}, { signal: controller.signal });
        await started.promise;
        controller.abort("stop");
        gate.resolve();
        await assert.rejects(running, (error) => error instanceof CancellationError);
        assert.equal(globalThis.__orcellStepExecuted, false);
      },
    );
  } finally {
    delete globalThis.__orcellLoadStarted;
    delete globalThis.__orcellLoadGate;
    delete globalThis.__orcellStepExecuted;
  }
});

test("cleans up retained resources", async () => {
  globalThis.__orcellResourceCleaned = false;
  try {
    await withGeneratedWorkflow(
      workflowNode(
        "retain.xml",
        [
          fixtureStep(
            "prepare",
            `${runtimeImport()}
export default function () {
  const release = retain(() => {
    globalThis.__orcellResourceCleaned = true;
  });
  setTimeout(() => {
    release();
  }, 20);
  return 1;
}`,
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      async (runWorkflow) => {
        assert.equal(await runWorkflow(), 1);
        assert.equal(globalThis.__orcellResourceCleaned, true);
      },
    );
  } finally {
    delete globalThis.__orcellResourceCleaned;
  }
});

test("loads an external step module reference", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "external.xml",
      [externalStep("load", "./load.mjs")],
      [],
      [output("nodes.load")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), 23);
    },
    {
      "./load.mjs": "export default function () { return 23; }\n",
    },
  );
});

test("runs anonymous nodes and special ids", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "ids.xml",
      [
        fixtureStep(undefined, "export default function () { globalThis.__orcellAnonymousRan = true; return 1; }"),
        fixtureStep(
          'weird "id"',
          "export default function () { return 29; }",
        ),
      ],
      [],
      [output('nodes["weird \\"id\\""]')],
    ),
    async (runWorkflow) => {
      globalThis.__orcellAnonymousRan = false;
      assert.equal(await runWorkflow(), 29);
      assert.equal(globalThis.__orcellAnonymousRan, true);
    },
  );
  delete globalThis.__orcellAnonymousRan;
});

test("does not initialize an unscheduled step module", async () => {
  globalThis.__orcellUnscheduledInitialized = false;
  try {
    await withGeneratedWorkflow(
      workflowNode(
        "unschedule-init.xml",
        [
          fixtureStep(
            "start",
            `${runtimeImport()}
export default function () {
  unschedule("later");
  return 1;
}`,
          ),
          fixtureStep(
            "later",
            `globalThis.__orcellUnscheduledInitialized = true;
export default function () { return 2; }`,
          ),
        ],
        [],
        [output("nodes.start")],
      ),
      async (runWorkflow) => {
        assert.equal(await runWorkflow(), 1);
        assert.equal(globalThis.__orcellUnscheduledInitialized, false);
      },
    );
  } finally {
    delete globalThis.__orcellUnscheduledInitialized;
  }
});

test("isolates context across repeated generated workflow runs", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "repeat.xml",
      [
        fixtureStep(
          "prepare",
          "export default function (input) { return input.number; }",
          [input("number", "input.number")],
        ),
      ],
      [input("number")],
      [output("nodes.prepare")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow({ number: 1 }), 1);
      assert.equal(await runWorkflow({ number: 2 }), 2);
    },
  );
});

test("does not run a workflow when the entry module is imported", async () => {
  globalThis.__orcellImportedRun = false;
  try {
    await withGeneratedWorkflow(
      workflowNode("import.xml", [
        fixtureStep(
          "prepare",
          `globalThis.__orcellImportedRun = true;
export default function () { return 1; }`,
        ),
      ]),
      async (_runWorkflow, _generated, directory) => {
        assert.equal(globalThis.__orcellImportedRun, false);
        const loaded = await import(pathToFileURL(join(directory, "entry.mjs")).href);
        assert.equal(typeof loaded.default, "function");
        assert.equal(globalThis.__orcellImportedRun, false);
      },
    );
  } finally {
    delete globalThis.__orcellImportedRun;
  }
});

test("preserves multiline template literals in generated expressions", async () => {
  await withGeneratedWorkflow(
    workflowNode(
      "template.xml",
      [],
      [input("label", "`first\n  second`")],
      [output("input.label")],
    ),
    async (runWorkflow) => {
      assert.equal(await runWorkflow(), "first\n  second");
    },
  );
});

test("repeats generation with identical results", () => {
  const workflow = workflowNode(
    "deterministic.xml",
    [
      fixtureStep("prepare", "export default function () { return 1; }"),
      scopeNode("process", [
        externalStep("load", "./load.mjs"),
      ]),
    ],
    [input("number", "10")],
    [output("nodes.prepare")],
  );
  const options = {
    runtimeModuleSpecifier: RUNTIME_SPECIFIER,
    resolveExternalStepModule() {
      return "file:///tmp/load.mjs";
    },
  };

  assert.deepEqual(generateWorkflow(workflow, options), generateWorkflow(workflow, options));
});

test("does not modify the original core model", () => {
  const workflow = workflowNode(
    "immutable.xml",
    [
      fixtureStep("prepare", "export default function () { return 1; }"),
      scopeNode("process", [externalStep("load", "./load.mjs")]),
    ],
    [input("number", "10")],
    [output("nodes.process")],
  );
  const before = structuredClone(workflow);

  generateWorkflow(workflow, {
    runtimeModuleSpecifier: RUNTIME_SPECIFIER,
    resolveExternalStepModule() {
      return "file:///tmp/load.mjs";
    },
  });

  assert.deepEqual(workflow, before);
});
