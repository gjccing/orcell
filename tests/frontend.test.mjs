import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildWorkflow, WorkflowStructureError, XmlParseError } from "../dist/index.js";
import { loadWorkflow } from "../dist/workflow-source.js";
import { loadFrontend } from "../self-hosting/frontend.mjs";

test("compiled frontend agrees with stage 0", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orcell-frontend-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { entryPath } = await buildWorkflow("self-hosting/frontend.xml", directory);
  const fixture = (name) => join("tests/fixtures/frontend", name + ".xml");

  for (const [name, Type] of [["malformed", XmlParseError], ["invalid", WorkflowStructureError]]) {
    await t.test(name, async () => {
      const path = fixture(name);
      let expected;
      await assert.rejects(loadWorkflow(path), (error) => {
        assert.ok(error instanceof Type);
        expected = error;
        return true;
      });
      await assert.rejects(loadFrontend(entryPath, path), (error) => {
        assert.ok(error instanceof Type);
        assert.equal(error.message, expected.message);
        if (Type === XmlParseError) {
          assert.deepEqual(error.location, expected.location);
        } else {
          assert.equal(error.sourcePath, expected.sourcePath);
          assert.ok(error.issues.length > 1);
          assert.ok(error.issues.some((issue) => issue.location?.line > 1));
          assert.deepEqual(error.issues, expected.issues);
        }
        return true;
      });
    });
  }

  await t.test("nested anonymous nodes and inert source", async () => {
    const path = fixture("nested");
    const model = await loadFrontend(entryPath, path);
    assert.deepEqual(model, await loadWorkflow(path));
    assert.equal(model.children.length, 1);
    assert.equal(model.metadata[0].disabled, true);
    assert.equal(model.metadata[0].content[0].name, "step");
    const inner = model.children[0].children[0];
    assert.equal(inner.id, undefined);
    const step = inner.children[0];
    assert.equal(step.id, undefined);
    assert.equal(step.location.line, 5);
    assert.equal(step.source.code, 'throw new Error("never execute"); export default () => 1');
    assert.equal(inner.outputs[0].name, undefined);
  });
});
