import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CancellationError,
  WorkflowStructureError,
  XmlParseError,
  buildWorkflow,
  runWorkflow,
  validateWorkflow,
} from "orcell";

function createDeferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function withWorkspace(run) {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceDirectory = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-host-src-"),
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-host-out-"));
  try {
    await run({ sourceDirectory, outputDirectory });
  } finally {
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
  }
}

async function writeXml(directory, name, contents, modules = {}) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  for (const [name, source] of Object.entries(modules)) {
    await writeFile(join(dirname(file), name), source);
  }
  await writeFile(file, contents);
  return file;
}

async function writeModule(directory, name, contents) {
  const file = join(directory, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

async function listArtifacts(outputDirectory) {
  const entries = await readdir(outputDirectory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("artifact-"))
    .map((entry) => entry.name)
    .sort();
}

test("imports the public host API from the package root", async () => {
  const api = await import("orcell");
  assert.equal(typeof api.buildWorkflow, "function");
  assert.equal(typeof api.runWorkflow, "function");
  assert.equal(typeof api.XmlParseError, "function");
  assert.equal(typeof api.CancellationError, "function");
  assert.equal(typeof api.WorkflowStructureError, "function");
});

test("builds a real XML file into an artifact and runs it to output", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "calculate.xml",
      `<workflow>
        <input name="number"><![CDATA[10]]></input>
        <step id="prepare" src="./writeXml-1.mjs">
          <input name="number"><![CDATA[input.number]]></input>
        </step>
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-1.mjs": `export default function (input) {
              return input.number * 2;
            }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(isAbsolute(artifact.sourcePath), true);
    assert.equal(isAbsolute(artifact.directory), true);
    assert.equal(isAbsolute(artifact.entryPath), true);
    assert.equal(artifact.entryPath, join(artifact.directory, "workflow.gen.mjs"));
    assert.equal(await runWorkflow(artifact.entryPath), 20);
    assert.equal(await runWorkflow(artifact.entryPath, { number: 4 }), 8);
  });
});

test("does not execute user code during build", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const marker = join(sourceDirectory, "executed.txt");
    const sourcePath = await writeXml(
      sourceDirectory,
      "no-exec.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-2.mjs" />
      </workflow>`, {
      "writeXml-2.mjs": `import { writeFileSync } from "node:fs";
            writeFileSync(${JSON.stringify(marker)}, "executed");
            throw new Error("user code executed during build");
            export default function () { return 1; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal((await stat(artifact.entryPath)).isFile(), true);
    await assert.rejects(() => stat(marker), { code: "ENOENT" });
  });
});

test("does not rebuild the workflow during run", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "no-rebuild.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-3.mjs" />
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-3.mjs": `export default function () { return 3; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    const before = await listArtifacts(outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath), 3);
    assert.deepEqual(await listArtifacts(outputDirectory), before);
  });
});

test("runs an artifact without reading the original XML again", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "no-xml.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-4.mjs" />
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-4.mjs": `export default function () { return 5; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    await rm(sourcePath);
    assert.equal(await runWorkflow(artifact.entryPath), 5);
  });
});

test("applies workflow input defaults, overrides, and required inputs", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const defaultsPath = await writeXml(
      sourceDirectory,
      "defaults.xml",
      `<workflow>
        <input name="number"><![CDATA[10]]></input>
        <output><![CDATA[input.number]]></output>
      </workflow>`,
    );
    const requiredPath = await writeXml(
      sourceDirectory,
      "required.xml",
      `<workflow>
        <input name="number"></input>
        <output><![CDATA[input.number]]></output>
      </workflow>`,
    );

    const defaults = await buildWorkflow(defaultsPath, outputDirectory);
    assert.equal(await runWorkflow(defaults.entryPath), 10);
    assert.equal(await runWorkflow(defaults.entryPath, { number: 3 }), 3);

    const required = await buildWorkflow(requiredPath, outputDirectory);
    await assert.rejects(
      () => runWorkflow(required.entryPath),
      /Missing required input: number/,
    );
    assert.equal(await runWorkflow(required.entryPath, { number: 7 }), 7);
  });
});

test("isolates supplied input at the public API entry", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "isolate-input.xml",
      `<workflow>
        <input name="payload"></input>
        <output><![CDATA[input.payload.value]]></output>
      </workflow>`,
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    const supplied = { payload: { value: 1 } };
    const running = runWorkflow(artifact.entryPath, supplied);
    supplied.payload.value = 2;
    assert.equal(await running, 1);
  });
});

test("returns named and anonymous workflow outputs", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const namedPath = await writeXml(
      sourceDirectory,
      "named.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-5.mjs" />
        <output name="result"><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-5.mjs": `export default function () { return 8; }`
    },
    );
    const anonymousPath = await writeXml(
      sourceDirectory,
      "anonymous.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-6.mjs" />
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-6.mjs": `export default function () { return 9; }`
    },
    );

    const named = await buildWorkflow(namedPath, outputDirectory);
    assert.equal((await runWorkflow(named.entryPath)).result, 8);
    const anonymous = await buildWorkflow(anonymousPath, outputDirectory);
    assert.equal(await runWorkflow(anonymous.entryPath), 9);
  });
});

test("runs nested scopes from XML", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "nested.xml",
      `<workflow>
        <input name="number"><![CDATA[10]]></input>
        <step id="prepare" src="./writeXml-7.mjs">
          <input name="number"><![CDATA[input.number]]></input>
        </step>
        <scope id="process">
          <input name="number"><![CDATA[nodes.prepare]]></input>
          <step id="calculate" src="./writeXml-8.mjs">
          <input name="number"><![CDATA[input.number]]></input>
        </step>
          <output><![CDATA[nodes.calculate]]></output>
        </scope>
        <output><![CDATA[nodes.process]]></output>
      </workflow>`, {
      "writeXml-7.mjs": `export default function (input) {
              return input.number * 2;
            }`,
      "writeXml-8.mjs": `export default function (input) {
                return input.number + 5;
              }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath), 25);
  });
});

test("runs multiple external steps from XML", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    await writeModule(
      sourceDirectory,
      "load.mjs",
      "export default function () { return 23; }\n",
    );
    const sourcePath = await writeXml(
      sourceDirectory,
      "steps.xml",
      `<workflow>
        <step id="inline" src="./writeXml-9.mjs" />
        <step id="external" src="./load.mjs"></step>
        <output><![CDATA[nodes.inline + nodes.external]]></output>
      </workflow>`, {
      "writeXml-9.mjs": `export default function () { return 4; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath), 27);
  });
});

test("resolves XML-relative module imports from external steps", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    await writeModule(
      sourceDirectory,
      "value.mjs",
      "export const value = 21;\n",
    );
    const sourcePath = await writeXml(
      sourceDirectory,
      "xml-relative.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-10.mjs" />
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-10.mjs": `import { value } from "./value.mjs";
            export default function () { return value; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath), 21);
  });
});

test("supports public runtime flow control from a step", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "control.xml",
      `<workflow>
        <step id="start" src="./writeXml-11.mjs" />
        <step id="later" src="./writeXml-12.mjs" />
        <output><![CDATA[nodes.start]]></output>
      </workflow>`, {
      "writeXml-11.mjs": `import { invoke, unschedule, wait } from "orcell/runtime";
            export default async function () {
              unschedule("later");
              const taskId = invoke("later");
              return wait(taskId);
            }`,
      "writeXml-12.mjs": `export default function () { return 17; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath), 17);
  });
});

test("retains and cleans up workflow resources", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    globalThis.__orcellHostResourceCleaned = false;
    const sourcePath = await writeXml(
      sourceDirectory,
      "retain.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-13.mjs" />
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-13.mjs": `import { retain } from "orcell/runtime";
            export default function () {
              const release = retain(() => {
                globalThis.__orcellHostResourceCleaned = true;
              });
              setTimeout(() => {
                release();
              }, 20);
              return 1;
            }`
    },
    );

    try {
      const artifact = await buildWorkflow(sourcePath, outputDirectory);
      assert.equal(await runWorkflow(artifact.entryPath), 1);
      assert.equal(globalThis.__orcellHostResourceCleaned, true);
    } finally {
      delete globalThis.__orcellHostResourceCleaned;
    }
  });
});

test("propagates workflow and child failures", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const stepPath = await writeXml(
      sourceDirectory,
      "step-failure.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-14.mjs" />
      </workflow>`, {
      "writeXml-14.mjs": `export default function () {
              throw new Error("step failed");
            }`
    },
    );
    const childPath = await writeXml(
      sourceDirectory,
      "child-failure.xml",
      `<workflow>
        <scope id="process">
          <step id="calculate" src="./writeXml-15.mjs" />
        </scope>
      </workflow>`, {
      "writeXml-15.mjs": `export default function () {
                throw new Error("scope failed");
              }`
    },
    );

    const stepArtifact = await buildWorkflow(stepPath, outputDirectory);
    await assert.rejects(() => runWorkflow(stepArtifact.entryPath), /step failed/);
    const childArtifact = await buildWorkflow(childPath, outputDirectory);
    await assert.rejects(
      () => runWorkflow(childArtifact.entryPath),
      /scope failed/,
    );
  });
});

test("fails the workflow when a background task fails", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "background-failure.xml",
      `<workflow>
        <step id="start" src="./writeXml-16.mjs" />
        <step id="later" src="./writeXml-17.mjs" />
        <output><![CDATA[nodes.start]]></output>
      </workflow>`, {
      "writeXml-16.mjs": `import { invoke, unschedule } from "orcell/runtime";
            export default function () {
              unschedule("later");
              invoke("later");
              return 1;
            }`,
      "writeXml-17.mjs": `export default async function () {
              globalThis.__orcellHostLaterRuns =
                (globalThis.__orcellHostLaterRuns ?? 0) + 1;
              await Promise.resolve();
              throw new Error("background failed");
            }`
    },
    );

    globalThis.__orcellHostLaterRuns = 0;
    try {
      const artifact = await buildWorkflow(sourcePath, outputDirectory);
      await assert.rejects(
        () => runWorkflow(artifact.entryPath),
        /background failed/,
      );
      assert.equal(globalThis.__orcellHostLaterRuns, 1);
    } finally {
      delete globalThis.__orcellHostLaterRuns;
    }
  });
});

test("cancels a running workflow and rejects a pre-aborted signal", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const started = createDeferred();
    globalThis.__orcellHostStarted = started;
    const sourcePath = await writeXml(
      sourceDirectory,
      "cancel.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-18.mjs" />
      </workflow>`, {
      "writeXml-18.mjs": `import { getSignal } from "orcell/runtime";
            export default async function () {
              const signal = getSignal();
              globalThis.__orcellHostStarted.resolve();
              await new Promise((_, reject) => {
                signal.addEventListener("abort", () => {
                  reject(signal.reason);
                });
              });
            }`
    },
    );

    try {
      const artifact = await buildWorkflow(sourcePath, outputDirectory);
      const controller = new AbortController();
      const running = runWorkflow(artifact.entryPath, {}, { signal: controller.signal });
      await started.promise;
      controller.abort("stop");
      await assert.rejects(running, (error) => error instanceof CancellationError);

      const aborted = AbortSignal.abort("already");
      await assert.rejects(
        () => runWorkflow(artifact.entryPath, {}, { signal: aborted }),
        (error) => error instanceof CancellationError,
      );
    } finally {
      delete globalThis.__orcellHostStarted;
    }
  });
});

test("repeats and concurrently runs the same artifact", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "repeat.xml",
      `<workflow>
        <input name="number"></input>
        <step id="prepare" src="./writeXml-19.mjs">
          <input name="number"><![CDATA[input.number]]></input>
        </step>
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-19.mjs": `export default async function (input) {
              await Promise.resolve();
              return input.number;
            }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(await runWorkflow(artifact.entryPath, { number: 1 }), 1);
    assert.equal(await runWorkflow(artifact.entryPath, { number: 2 }), 2);
    const [first, second] = await Promise.all([
      runWorkflow(artifact.entryPath, { number: 3 }),
      runWorkflow(artifact.entryPath, { number: 4 }),
    ]);
    assert.equal(first, 3);
    assert.equal(second, 4);
  });
});

test("isolates context across different workflows", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const firstPath = await writeXml(
      sourceDirectory,
      "first.xml",
      `<workflow>
        <input name="value"></input>
        <output><![CDATA[input.value]]></output>
      </workflow>`,
    );
    const secondPath = await writeXml(
      sourceDirectory,
      "second.xml",
      `<workflow>
        <input name="value"></input>
        <output><![CDATA[input.value]]></output>
      </workflow>`,
    );

    const first = await buildWorkflow(firstPath, outputDirectory);
    const second = await buildWorkflow(secondPath, outputDirectory);
    const [firstResult, secondResult] = await Promise.all([
      runWorkflow(first.entryPath, { value: 11 }),
      runWorkflow(second.entryPath, { value: 22 }),
    ]);
    assert.equal(firstResult, 11);
    assert.equal(secondResult, 22);
  });
});

async function prependEntryTopLevelProbe(entryPath, marker) {
  const original = await readFile(entryPath, "utf8");
  const runtimeUrl = pathToFileURL(resolve("dist/runtime.js")).href;
  await writeFile(
    entryPath,
    [
      `import { invoke as __isolationInvoke } from ${JSON.stringify(runtimeUrl)};`,
      "try {",
      '  __isolationInvoke("secret");',
      `  globalThis[${JSON.stringify(marker)}] = "leaked";`,
      "} catch {",
      `  globalThis[${JSON.stringify(marker)}] = "isolated";`,
      "}",
      original,
    ].join("\n"),
  );
}

function isolationProbeSource() {
  return `(() => {
    try {
      globalThis.__orcellIsolationInvoke("secret");
      return "leaked";
    } catch {
      return "isolated";
    }
  })()`;
}

test("does not inherit the caller runtime binding for a root workflow", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const childXml = `<workflow>
        <input name="fromInput"><![CDATA[${isolationProbeSource()}]]></input>
        <step id="probe" src="./child-24.mjs" />
        <output name="input"><![CDATA[input.fromInput]]></output>
        <output name="step"><![CDATA[nodes.probe]]></output>
        <output name="output"><![CDATA[${isolationProbeSource()}]]></output>
      </workflow>`;
    const childModules = {"child-24.mjs": `import { invoke } from "orcell/runtime";
            export default function () {
              try {
                invoke("secret");
                return "leaked";
              } catch {
                return "isolated";
              }
            }`};

    const apiChildPath = await writeXml(
      sourceDirectory,
      "child-api.xml",
      childXml,
      childModules,
    );
    const entryChildPath = await writeXml(
      sourceDirectory,
      "child-entry.xml",
      childXml,
      childModules,
    );
    const apiChild = await buildWorkflow(apiChildPath, outputDirectory);
    const entryChild = await buildWorkflow(entryChildPath, outputDirectory);
    await prependEntryTopLevelProbe(apiChild.entryPath, "__orcellApiTopLevel");

    const parentPath = await writeXml(
      sourceDirectory,
      "parent.xml",
      `<workflow>
        <step id="secret" src="./writeXml-20.mjs" />
        <step id="via-api" src="./writeXml-21.mjs" />
        <step id="via-entry" src="./writeXml-22.mjs" />
        <output name="api"><![CDATA[nodes["via-api"]]]></output>
        <output name="entry"><![CDATA[nodes["via-entry"]]]></output>
      </workflow>`, {
      "writeXml-20.mjs": `export default function () { return "secret"; }`,
      "writeXml-21.mjs": `import { getSignal, invoke } from "orcell/runtime";
            import { runWorkflow } from "orcell";
            export default async function () {
              globalThis.__orcellIsolationInvoke = invoke;
              const child = await runWorkflow(${JSON.stringify(apiChild.entryPath)});
              return {
                topLevel: globalThis.__orcellApiTopLevel,
                input: child.input,
                step: child.step,
                output: child.output,
                parent: getSignal() instanceof AbortSignal ? "bound" : "lost",
              };
            }`,
      "writeXml-22.mjs": `import { getSignal, invoke } from "orcell/runtime";
            export default async function () {
              globalThis.__orcellIsolationInvoke = invoke;
              const loaded = await import(${JSON.stringify(entryChild.entryUrl)});
              const child = await loaded.default();
              return {
                input: child.input,
                step: child.step,
                output: child.output,
                parent: getSignal() instanceof AbortSignal ? "bound" : "lost",
              };
            }`
    },
    );

    try {
      const parent = await buildWorkflow(parentPath, outputDirectory);
      const output = await runWorkflow(parent.entryPath);
      assert.equal(output.api.topLevel, "isolated");
      assert.equal(output.api.input, "isolated");
      assert.equal(output.api.step, "isolated");
      assert.equal(output.api.output, "isolated");
      assert.equal(output.api.parent, "bound");
      assert.equal(output.entry.input, "isolated");
      assert.equal(output.entry.step, "isolated");
      assert.equal(output.entry.output, "isolated");
      assert.equal(output.entry.parent, "bound");
    } finally {
      delete globalThis.__orcellApiTopLevel;
      delete globalThis.__orcellIsolationInvoke;
    }
  });
});

test("preserves XML parse errors", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "broken.xml",
      "<workflow><step></workflow>",
    );
    await assert.rejects(
      () => buildWorkflow(sourcePath, outputDirectory),
      (error) => error instanceof XmlParseError,
    );
  });
});

test("preserves original structure validation diagnostics", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "invalid-structure.xml",
      "<flow></flow>",
    );
    await assert.rejects(
      () => buildWorkflow(sourcePath, outputDirectory),
      (error) => {
        assert.equal(error instanceof WorkflowStructureError, true);
        assert.equal(error.sourcePath, sourcePath);
        assert.equal(error.issues.length > 0, true);
        assert.equal(error.issues[0].code, "root-not-workflow");
        return true;
      },
    );
  });
});

test("rejects an invalid expression during build", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "invalid-expression.xml",
      `<workflow>
        <output><![CDATA[const value = 1]]></output>
      </workflow>`,
    );
    await assert.rejects(
      () => buildWorkflow(sourcePath, outputDirectory),
      /Invalid expression/,
    );
  });
});

test("rejects a missing artifact or an illegal default export", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    await assert.rejects(() =>
      runWorkflow(join(outputDirectory, "missing.mjs")),
    );

    const illegal = await writeModule(
      sourceDirectory,
      "illegal.mjs",
      "export default 1;\n",
    );
    await assert.rejects(
      () => runWorkflow(illegal),
      /default export must be a function/,
    );
  });
});

test("builds and runs a source path with special characters", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = await writeXml(
      sourceDirectory,
      "flow #1 (copy)+&.xml",
      `<workflow>
        <step id="prepare" src="./writeXml-23.mjs" />
        <output><![CDATA[nodes.prepare]]></output>
      </workflow>`, {
      "writeXml-23.mjs": `export default function () { return 81; }`
    },
    );

    const artifact = await buildWorkflow(sourcePath, outputDirectory);
    assert.equal(artifact.sourcePath, sourcePath);
    assert.equal(await runWorkflow(artifact.entryPath), 81);
  });
});

test("keeps the package public export boundary", async () => {
  const api = await import("orcell");
  assert.deepEqual(Object.keys(api).sort(), [
    "CancellationError",
    "WorkflowStructureError",
    "XmlParseError",
    "buildWorkflow",
    "runWorkflow",
    "startWorkflow",
    "validateWorkflow",
  ]);

  const runtime = await import("orcell/runtime");
  assert.deepEqual(Object.keys(runtime).sort(), [
    "bindCallback",
    "cancel",
    "defer",
    "getSignal",
    "invoke",
    "releaseTask",
    "retain",
    "settle",
    "unschedule",
    "wait",
  ]);

  await assert.rejects(() => import("orcell/compiler"));
  await assert.rejects(() => import("orcell/artifact"));
  await assert.rejects(() => import("orcell/dist/workflow-artifact.js"));
});

test("resource validation uses artifact paths, requires readable files and checks structure first", async () => {
  await withWorkspace(async ({ sourceDirectory }) => {
    const step = await writeModule(sourceDirectory, "a #1%.mjs", "invalid JS!");
    const check = async src => {
      const file = await writeXml(sourceDirectory, "resources.xml",
        `<workflow><step src="${src}"/></workflow>`);
      await validateWorkflow(file);
      await validateWorkflow(file, { resources: true });
    };
    await check(pathToFileURL(step).href);
    await check(step);
    await assert.rejects(check("."), /regular file/);
    if (process.platform !== "win32" && process.getuid() !== 0) {
      await chmod(step, 0);
      await assert.rejects(check("./a #1%.mjs"), { code: "EACCES" });
    }
    const invalid = await writeXml(sourceDirectory, "invalid.xml",
      '<workflow><step src="./missing.mjs"/><output>1 +</output></workflow>');
    await assert.rejects(validateWorkflow(invalid, { resources: true }), /Invalid expression/);
  });
});
