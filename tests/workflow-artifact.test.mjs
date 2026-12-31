import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildWorkflowArtifact } from "../dist/workflow-artifact.js";

let fixtureSequence = 0;
function fixtureStep(sourcePath, id, code, inputs = []) {
  const src = `./step-fixture-${++fixtureSequence}.mjs`;
  writeFileSync(resolve(dirname(sourcePath), src), code);
  return externalStep(id, src, inputs);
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

async function withWorkspace(run, sourceDirectoryName = "source") {
  await mkdir(join(process.cwd(), ".workflow"), { recursive: true });
  const sourceRoot = await mkdtemp(
    join(process.cwd(), ".workflow", "orcell-artifact-src-"),
  );
  const sourceDirectory = join(sourceRoot, sourceDirectoryName);
  await mkdir(sourceDirectory, { recursive: true });
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-artifact-out-"));
  try {
    await run({ sourceRoot, sourceDirectory, outputDirectory });
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
  }
}

async function writeSourceFile(directory, relativePath, contents) {
  const file = join(directory, relativePath);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, contents);
  return file;
}

async function loadArtifact(artifact) {
  const loaded = await import(artifact.entryUrl);
  return loaded.default;
}

async function listRelativeFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(
        ...(await listRelativeFiles(join(directory, entry.name), relativePath)),
      );
      continue;
    }
    files.push(relativePath);
  }
  return files.sort();
}

test("creates an independent artifact directory with the complete file layout", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "calculate.xml");
    const xml = "<workflow></workflow>\n";
    await writeFile(sourcePath, xml);

    const artifact = await buildWorkflowArtifact(
      workflowNode(sourcePath, [
        fixtureStep(sourcePath, "prepare", "export default function () { return 1; }"),
      ]),
      outputDirectory,
    );

    assert.equal(artifact.sourcePath, sourcePath);
    assert.equal(isAbsolute(artifact.directory), true);
    assert.equal(isAbsolute(artifact.entryPath), true);
    assert.equal(dirname(artifact.directory), resolve(outputDirectory));
    assert.equal(artifact.entryPath, join(artifact.directory, "workflow.gen.mjs"));
    assert.equal(artifact.entryUrl, pathToFileURL(artifact.entryPath).href);
    assert.deepEqual(await listRelativeFiles(artifact.directory), [
        "workflow.gen.mjs",
    ]);
    assert.equal(await readFile(sourcePath, "utf8"), xml);
  });
});

test("writes no generated step files for nested scopes", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "nested.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(sourcePath, [
        fixtureStep(sourcePath, "first", "export default function () { return 1; }"),
        scopeNode("group", [
          fixtureStep(sourcePath, "inner-a", "export default function () { return 2; }"),
          fixtureStep(sourcePath, "inner-b", "export default function () { return 3; }"),
        ]),
      ]),
      outputDirectory,
    );

    assert.deepEqual(await listRelativeFiles(artifact.directory), [
        "workflow.gen.mjs",
    ]);
  });
});

test("loads the generated entry with Node.js native ESM", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "loadable.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath, "prepare", "export default function () { return 7; }"),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 7);
  });
});

test("does not overwrite a previous artifact when the same workflow is rebuilt", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "rebuild.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const first = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [fixtureStep(sourcePath, "prepare", "export default function () { return 1; }")],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    const second = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [fixtureStep(sourcePath, "prepare", "export default function () { return 2; }")],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    assert.notEqual(first.directory, second.directory);
    assert.equal((await stat(first.entryPath)).isFile(), true);
    assert.equal((await stat(second.entryPath)).isFile(), true);
    assert.equal(await (await loadArtifact(first))(), 1);
    assert.equal(await (await loadArtifact(second))(), 2);
    assert.deepEqual(await listRelativeFiles(first.directory), ["workflow.gen.mjs"]);
    assert.deepEqual(await listRelativeFiles(second.directory), ["workflow.gen.mjs"]);
  });
});

test("does not reuse the generated entry cache across artifacts with different external modules", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "cache.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const first = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [fixtureStep(sourcePath, "prepare", "export default function () { return 1; }")],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    const firstRun = await loadArtifact(first);
    assert.equal(await firstRun(), 1);

    const second = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [fixtureStep(sourcePath, "prepare", "export default function () { return 2; }")],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    const secondRun = await loadArtifact(second);
    assert.equal(await secondRun(), 2);
    assert.equal(await firstRun(), 1);
  });
});

test("reuses native ESM module state when steps share the same src", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "shared.xml");
    await writeSourceFile(sourceDirectory, "counter.mjs", "let count = 0; export default () => ++count;");
    const artifact = await buildWorkflowArtifact(
      workflowNode(sourcePath, [externalStep("first", "./counter.mjs"), externalStep("second", "./counter.mjs")], [], [output("[nodes.first, nodes.second]")]),
      outputDirectory,
    );
    const run = await loadArtifact(artifact);
    assert.deepEqual(await run(), [1, 2]);
    assert.deepEqual(await run(), [3, 4]);
  });
});

test("cleans up a partial artifact when the build fails", async (t) => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "failure.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    const keepFile = join(outputDirectory, "keep.txt");
    await writeFile(keepFile, "keep\n");
    const keepDirectory = join(outputDirectory, "keep-artifact");
    await mkdir(keepDirectory);

    // Fail the final write deterministically, independent of OS path limits.
    const original = fs.writeFile;
    const failure = new Error("entry write failed");
    const writer = t.mock.method(fs, "writeFile", async (path, ...args) => {
      if (basename(path) === "workflow.gen.mjs") {
        assert.deepEqual(await listRelativeFiles(dirname(path)), []);
        throw failure;
      }
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        buildWorkflowArtifact(
          workflowNode(sourcePath, [
            fixtureStep(sourcePath, "prepare", "export default function () { return 1; }"),
          ]),
          outputDirectory,
        ),
        (error) => error === failure,
      );
    } finally {
      writer.mock.restore();
      syncBuiltinESMExports();
    }

    const leftovers = (await readdir(outputDirectory)).filter((name) =>
      name.startsWith("artifact-"),
    );
    assert.deepEqual(leftovers, []);
    assert.equal(await readFile(keepFile, "utf8"), "keep\n");
    assert.equal((await stat(keepDirectory)).isDirectory(), true);
    assert.equal(await readFile(sourcePath, "utf8"), "<workflow></workflow>\n");
  });
});

test("resolves a relative external src from the original XML directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "external.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "lib/load.mjs",
      "export default function () { return 11; }\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [externalStep("load", "./lib/load.mjs")],
        [],
        [output("nodes.load")],
      ),
      outputDirectory,
    );

    assert.deepEqual(await listRelativeFiles(artifact.directory), [
      "workflow.gen.mjs",
    ]);
    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 11);
  });
});

test("resolves external static relative imports from the source module directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "static-import.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "value.mjs",
      "export const value = 21;\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            [
              'import { value } from "./value.mjs";',
              "export default function () { return value; }",
            ].join("\n"),
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 21);
  });
});

test("resolves external re-exports from the source module directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "reexport.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "impl.mjs",
      "export default function () { return 22; }\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            'export { default } from "./impl.mjs";\n',
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 22);
  });
});

test("resolves external dynamic relative imports from the source module directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "dynamic-import.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "dynamic-value.mjs",
      "export const value = 23;\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            [
              "export default async function () {",
              '  const loaded = await import("./dynamic-value.mjs");',
              "  return loaded.value;",
              "}",
            ].join("\n"),
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 23);
  });
});

test("resolves computed dynamic imports from the original XML directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "computed-import.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "computed-value.mjs",
      "export const value = 24;\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            [
              "export default async function () {",
              '  const specifier = "./computed-value.mjs";',
              "  const loaded = await import(specifier);",
              "  return loaded.value;",
              "}",
            ].join("\n"),
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 24);
  });
});

test("resolves bare package imports from an external step module", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "bare-import.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            [
              'import { parse } from "acorn";',
              "export default function () {",
              '  return parse("1 + 1", { ecmaVersion: "latest" }).type;',
              "}",
            ].join("\n"),
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), "Program");
  });
});

test("resolves Node.js built-in imports from an external step module", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "builtin-import.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            [
              'import { basename } from "node:path";',
              'export default function () { return basename("/tmp/orcell.xml"); }',
            ].join("\n"),
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), "orcell.xml");
  });
});

test("resolves dynamic imports in entry expressions from the original XML directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "entry-import.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "entry-value.mjs",
      "export const value = 25;\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [],
        [],
        [output('(await import("./entry-value.mjs")).value')],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 25);
  });
});

test("shares the public runtime binding with external modules", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "runtime-binding.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [
          fixtureStep(sourcePath,
            "prepare",
            [
              'import { getSignal } from "orcell/runtime";',
              "export default function () {",
              "  return getSignal() instanceof AbortSignal;",
              "}",
            ].join("\n"),
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), true);
  });
});

test("leaves external module native imports unchanged", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "external-native.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "ext/helper.mjs",
      "export const value = 31;\n",
    );
    await writeSourceFile(
      sourceDirectory,
      "ext/step.mjs",
      [
        'import { value } from "./helper.mjs";',
        "export default function () { return value; }",
        "",
      ].join("\n"),
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [externalStep("load", "./ext/step.mjs")],
        [],
        [output("nodes.load")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 31);
  });
});

test("does not change resolution for unrelated modules", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "unrelated.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    const unrelatedDirectory = join(sourceDirectory, "unrelated");
    await writeSourceFile(
      unrelatedDirectory,
      "value.mjs",
      "export const value = 41;\n",
    );
    const unrelatedEntry = await writeSourceFile(
      unrelatedDirectory,
      "entry.mjs",
      'export { value } from "./value.mjs";\n',
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [fixtureStep(sourcePath, "prepare", "export default function () { return 1; }")],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    await loadArtifact(artifact);

    const unrelated = await import(pathToFileURL(unrelatedEntry).href);
    assert.equal(unrelated.value, 41);
  });
});

test("keeps relative import bases isolated across workflows", async () => {
  await withWorkspace(async ({ sourceRoot, outputDirectory }) => {
    const firstDirectory = join(sourceRoot, "workflow-a");
    const secondDirectory = join(sourceRoot, "workflow-b");
    await mkdir(firstDirectory);
    await mkdir(secondDirectory);
    const firstSource = join(firstDirectory, "a.xml");
    const secondSource = join(secondDirectory, "b.xml");
    await writeFile(firstSource, "<workflow></workflow>\n");
    await writeFile(secondSource, "<workflow></workflow>\n");
    await writeSourceFile(firstDirectory, "shared.mjs", "export const value = 51;\n");
    await writeSourceFile(secondDirectory, "shared.mjs", "export const value = 52;\n");

    const sharedCode = [
      'import { value } from "./shared.mjs";',
      "export default function () { return value; }",
    ].join("\n");

    const first = await buildWorkflowArtifact(
      workflowNode(
        firstSource,
        [fixtureStep(firstSource, "prepare", sharedCode)],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    const second = await buildWorkflowArtifact(
      workflowNode(
        secondSource,
        [fixtureStep(secondSource, "prepare", sharedCode)],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    assert.equal(await (await loadArtifact(first))(), 51);
    assert.equal(await (await loadArtifact(second))(), 52);
  });
});

test("runs multiple artifacts concurrently", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const firstSource = join(sourceDirectory, "concurrent-a.xml");
    const secondSource = join(sourceDirectory, "concurrent-b.xml");
    await writeFile(firstSource, "<workflow></workflow>\n");
    await writeFile(secondSource, "<workflow></workflow>\n");

    const first = await buildWorkflowArtifact(
      workflowNode(
        firstSource,
        [
          fixtureStep(firstSource,
            "prepare",
            "export default async function () { await Promise.resolve(); return 61; }",
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    const second = await buildWorkflowArtifact(
      workflowNode(
        secondSource,
        [
          fixtureStep(secondSource,
            "prepare",
            "export default async function () { await Promise.resolve(); return 62; }",
          ),
        ],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const [firstRun, secondRun] = await Promise.all([
      loadArtifact(first),
      loadArtifact(second),
    ]);
    const [firstResult, secondResult] = await Promise.all([
      firstRun(),
      secondRun(),
    ]);
    assert.equal(firstResult, 61);
    assert.equal(secondResult, 62);
  });
});

test("leaves external module source and import.meta.url unchanged", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "preserve.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    const source = [
      'import { value } from "./preserved.mjs";',
      "",
      "export default function () {",
      "  return value;",
      "}",
      "",
    ].join("\n");
    await writeSourceFile(
      sourceDirectory,
      "preserved.mjs",
      "export const value = 71;\n",
    );

    const step = fixtureStep(sourcePath, "prepare", source);
    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [step],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );

    const written = await readFile(resolve(sourceDirectory, step.source.src), "utf8");
    assert.equal(written, source);
    assert.equal(await (await loadArtifact(artifact))(), 71);

    const identityStep = fixtureStep(sourcePath, "prepare", "export default function () { return import.meta.url; }");
    const identityArtifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [identityStep],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    const moduleUrl = await (await loadArtifact(identityArtifact))();
    assert.equal(
      moduleUrl,
      pathToFileURL(
        await realpath(resolve(sourceDirectory, identityStep.source.src)),
      ).href,
    );
    assert.notEqual(moduleUrl, pathToFileURL(await realpath(sourcePath)).href);
  });
});

test("does not execute user code during build", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "no-exec.xml");
    const marker = join(sourceDirectory, "executed.txt");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(sourcePath, [
        fixtureStep(sourcePath,
          "prepare",
          [
            'import { writeFileSync } from "node:fs";',
            `writeFileSync(${JSON.stringify(marker)}, "executed");`,
            'throw new Error("user code executed during build");',
            "export default function () { return 1; }",
          ].join("\n"),
        ),
      ]),
      outputDirectory,
    );

    assert.equal((await stat(artifact.entryPath)).isFile(), true);
    await assert.rejects(() => stat(marker), { code: "ENOENT" });
  });
});

test("supports source paths with spaces and special characters", async () => {
  await withWorkspace(
    async ({ sourceDirectory, outputDirectory }) => {
      const sourcePath = join(sourceDirectory, "flow #1 (copy)+&.xml");
      await writeFile(sourcePath, "<workflow></workflow>\n");
      await writeSourceFile(
        sourceDirectory,
        "special value.mjs",
        "export const value = 81;\n",
      );

      const artifact = await buildWorkflowArtifact(
        workflowNode(
          sourcePath,
          [
            fixtureStep(sourcePath,
              "prepare",
              [
                'import { value } from "./special value.mjs";',
                "export default function () { return value; }",
              ].join("\n"),
            ),
          ],
          [],
          [output("nodes.prepare")],
        ),
        outputDirectory,
      );

      const runWorkflow = await loadArtifact(artifact);
      assert.equal(await runWorkflow(), 81);
    },
    "source dir #1 (copy)+&",
  );
});

async function withOutsideWorkspace(run) {
  const sourceDirectory = await mkdtemp(join(tmpdir(), "orcell-outside-src-"));
  const outputDirectory = await mkdtemp(join(tmpdir(), "orcell-outside-out-"));
  try {
    await run({ sourceDirectory, outputDirectory });
  } finally {
    await rm(sourceDirectory, { recursive: true, force: true });
    await rm(outputDirectory, { recursive: true, force: true });
  }
}

async function writeFakeOrcellPackage(directory) {
  const packageDirectory = join(directory, "node_modules", "orcell");
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(
    join(packageDirectory, "package.json"),
    JSON.stringify({
      name: "orcell",
      type: "module",
      exports: {
        "./runtime": "./runtime.js",
      },
    }),
  );
  await writeFile(
    join(packageDirectory, "runtime.js"),
    [
      "export const foreign = true;",
      "export function getSignal() {",
      '  throw new Error("resolved a foreign orcell package");',
      "}",
      "",
    ].join("\n"),
  );
}

test("resolves orcell/runtime in generated entry expressions outside the repository", async () => {
  await withOutsideWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "outside-runtime.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [],
        [],
        [output('(await import("orcell/runtime")).getSignal === (await import(' + JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href) + ')).getSignal')],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), true);
  });
});

test("keeps generated entry expressions on the shared runtime when a local orcell package exists", async () => {
  await withOutsideWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "foreign-runtime.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeFakeOrcellPackage(sourceDirectory);

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [],
        [],
        [output('(await import("orcell/runtime")).getSignal === (await import(' + JSON.stringify(new URL("../dist/runtime.js", import.meta.url).href) + ')).getSignal')],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), true);
  });
});

test("does not change orcell/runtime resolution for non-generated modules", async () => {
  await withOutsideWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "native-runtime.xml");
    await writeFile(sourcePath, "<workflow></workflow>\n");

    const outsideImporter = await writeSourceFile(
      sourceDirectory,
      "outside-importer.mjs",
      'export { getSignal } from "orcell/runtime";\n',
    );
    await assert.rejects(
      () => import(pathToFileURL(outsideImporter).href),
      { code: "ERR_MODULE_NOT_FOUND" },
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [fixtureStep(sourcePath, "prepare", "export default function () { return 1; }")],
        [],
        [output("nodes.prepare")],
      ),
      outputDirectory,
    );
    await loadArtifact(artifact);

    await assert.rejects(
      () => import(`${pathToFileURL(outsideImporter).href}?after-hook`),
      { code: "ERR_MODULE_NOT_FOUND" },
    );

    const fakeDirectory = join(sourceDirectory, "foreign-package");
    await mkdir(fakeDirectory);
    await writeFakeOrcellPackage(fakeDirectory);
    const foreignImporter = await writeSourceFile(
      fakeDirectory,
      "foreign-importer.mjs",
      'export { foreign } from "orcell/runtime";\n',
    );
    const foreignModule = await import(pathToFileURL(foreignImporter).href);
    assert.equal(foreignModule.foreign, true);
  });
});

test("loads external src values that contain spaces, hash, percent, and unicode", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "special-src.xml");
    const src = "./steps/load #1 100% café.mjs";
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeSourceFile(
      sourceDirectory,
      "steps/load #1 100% café.mjs",
      "export default function () { return 91; }\n",
    );

    const artifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [externalStep("load", src)],
        [],
        [output("nodes.load")],
      ),
      outputDirectory,
    );

    const runWorkflow = await loadArtifact(artifact);
    assert.equal(await runWorkflow(), 91);
  });
});

test("supports explicit file URLs and absolute external file paths", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    const sourcePath = join(sourceDirectory, "absolute-src.xml");
    const absoluteFile = join(sourceDirectory, "absolute-step.mjs");
    const fileUrlFile = join(sourceDirectory, "file-url-step.mjs");
    await writeFile(sourcePath, "<workflow></workflow>\n");
    await writeFile(
      absoluteFile,
      "export default function () { return 92; }\n",
    );
    await writeFile(
      fileUrlFile,
      "export default function () { return 93; }\n",
    );

    const absoluteArtifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [externalStep("load", absoluteFile)],
        [],
        [output("nodes.load")],
      ),
      outputDirectory,
    );
    assert.equal(await (await loadArtifact(absoluteArtifact))(), 92);

    const fileUrlArtifact = await buildWorkflowArtifact(
      workflowNode(
        sourcePath,
        [externalStep("load", pathToFileURL(fileUrlFile).href)],
        [],
        [output("nodes.load")],
      ),
      outputDirectory,
    );
    assert.equal(await (await loadArtifact(fileUrlArtifact))(), 93);
  });
});

test("resolves external step and entry imports after moving the artifact directory", async () => {
  await withWorkspace(async ({ sourceDirectory, outputDirectory }) => {
    await writeSourceFile(sourceDirectory, "value.mjs", "export const value = 21;");
    const artifact = await buildWorkflowArtifact(
      workflowNode(
        join(sourceDirectory, "workflow.xml"),
        [fixtureStep(join(sourceDirectory, "workflow.xml"), "read", `
          import { value } from "./value.mjs";
          import { getSignal } from "orcell/runtime";
          export default () => getSignal().aborted ? 0 : value;
        `)],
        [],
        [output('nodes.read + (await import("./value.mjs")).value')],
      ),
      outputDirectory,
    );
    const moved = join(outputDirectory, "moved #1");
    await rename(artifact.directory, moved);
    const entry = pathToFileURL(join(moved, "workflow.gen.mjs"));
    const { default: run } = await import(entry.href);
    assert.equal(await run({}), 42);
  });
});
