import { test } from "node:test";
import assert from "node:assert/strict";

test("built module loads", async () => {
  const module = await import("../dist/index.js");
  assert.equal(typeof module, "object");
  assert.notEqual(module, null);
});
