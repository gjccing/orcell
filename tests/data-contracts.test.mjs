import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildWorkflow, runWorkflow, validateWorkflow } from "orcell";

async function fixture(t, xml, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "orcell-contract-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const put = (name, text) => writeFile(join(dir, name), text);
  await put("root.xml", xml);
  for (const [name, value] of Object.entries(files)) await put(name, value);
  const source = join(dir, "root.xml");
  return { dir, source, put, build: () => buildWorkflow(source, join(dir, "out")) };
}

test("validate and build check local schema documents, including unused definitions", async t => {
  const { source, put, build } = await fixture(t, `<workflow>
    <input name="value" schema="./contract.json"/>
    <step src="./boom.mjs"/>
    <comment disabled="true" text="unused"><output schema="./absent">0</output></comment>
  </workflow>`, { "boom.mjs": 'throw Error("module evaluated")' });
  const good = JSON.stringify({
    $defs: { item: { type: "string" } }, items: { $ref: "#/$defs/item" },
    examples: [{ $ref: "some literal text" }], properties: { $ref: true },
  });
  for (const content of [undefined, "{invalid", "5", '{"type":"bogus"}',
    '{"$schema":"https://json-schema.org/draft-07/schema"}',
    '{"$ref":"#/$defs/absent"}', '{"$defs":{"bad":{"$ref":"#/absent"}}}',
    '{"$defs":{"bad":{"type":"bad"}}}', '{"$ref":"./cross-file.json"}',
    '{"$ref":"https://json-schema.org/draft/2020-12/schema"}',
    '{"$defs":{"unused":{"$ref":"https://example.invalid/schema"}}}']) {
    if (content !== undefined) await put("contract.json", content);
    for (const check of [build, () => validateWorkflow(source)]) {
      await assert.rejects(check(), /root.xml:2:\d+ schema .\/contract.json/);
    }
  }
  await put("contract.json", good);
  await validateWorkflow(source, { resources: true });
  await build();
  for (const ref of ["bare.json", "https://example.invalid/schema"]) {
    await put("root.xml", `<workflow><output schema="${ref}">0</output></workflow>`);
    await assert.rejects(build(), /explicit local schema path/);
  }
});

test("logical XML paths locate schemas and moved artifacts share prepared definitions", async t => {
  const { dir, build, put } = await fixture(t, "");
  await mkdir(join(dir, "physical"));
  const contract = join(dir, "value #.json");
  await put("value #.json", '{"type":"string","minLength":1}');
  await put("physical/child.xml", '<workflow><output schema="./value #.json">"ok"</output></workflow>');
  await symlink(join(dir, "physical/child.xml"), join(dir, "alias.xml"));
  await put("root.xml", `<workflow><input name="x" schema="${contract}">"ok"</input>
    <step id="call" src="./alias.xml"/><output schema="${pathToFileURL(contract)}">nodes.call</output></workflow>`);
  const { directory } = await build();
  assert.equal((await readdir(directory)).filter(f => f.startsWith("schema-")).length, 1);
  const moved = join(dir, "moved");
  await rename(directory, moved);
  for (const name of ["value #.json", "root.xml", "physical/child.xml"]) await rm(join(dir, name));
  assert.equal(await runWorkflow(join(moved, "workflow.gen.mjs")), "ok");
});

test("schema changes update the declaring definition identity", async t => {
  const { put, build } = await fixture(t, '<workflow><step src="./child.xml"/></workflow>', {
    "child.xml": '<workflow><output schema="./c.json">42</output></workflow>',
  });
  async function identity(schema) {
    await put("c.json", schema);
    const events = [];
    await runWorkflow((await build()).entryPath, {}, { onEvent: e => events.push(e) });
    return events.find(e => e.type === "workflow.definition").nodes[0].childDefinitionIdentity;
  }
  const before = await identity('{"type":"integer"}');
  assert.ok(before);
  assert.equal(await identity('{"type":"integer"}'), before);
  assert.notEqual(await identity('{"type":"number"}'), before);
});
