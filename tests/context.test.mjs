import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createContext } from "../dist/runtime/context.js";
import {
  createScopeInstance,
  createWorkflowInstance,
} from "../dist/runtime/container-instance.js";

test("creates an empty context", () => {
  const snapshot = createContext().snapshot();
  assert.deepEqual(Object.keys(snapshot.input), []);
  assert.deepEqual(Object.keys(snapshot.nodes), []);
  assert.equal(Object.getPrototypeOf(snapshot.input), null);
  assert.equal(Object.getPrototypeOf(snapshot.nodes), null);
});

test("writes and reads input data", () => {
  const context = createContext();
  context.setInput("value", 10);
  assert.equal(context.snapshot().input.value, 10);
});

test("writes and reads node results", () => {
  const context = createContext();
  context.setNodeResult("calculate", 20);
  assert.equal(context.snapshot().nodes.calculate, 20);
});

test("keeps input and nodes namespaces isolated", () => {
  const context = createContext();
  context.setInput("value", 10);
  context.setNodeResult("value", 20);
  const snapshot = context.snapshot();
  assert.equal(snapshot.input.value, 10);
  assert.equal(snapshot.nodes.value, 20);
});

test("overwrites data written to the same namespace key", () => {
  const context = createContext();
  context.setInput("value", 1);
  context.setInput("value", 2);
  context.setNodeResult("calculate", "first");
  context.setNodeResult("calculate", "second");
  const snapshot = context.snapshot();
  assert.equal(snapshot.input.value, 2);
  assert.equal(snapshot.nodes.calculate, "second");
});

test("clones data on write", () => {
  const context = createContext();
  const data = { value: 1 };
  context.setInput("data", data);
  data.value = 2;
  assert.equal(context.snapshot().input.data.value, 1);
});

test("clones data on snapshot read", () => {
  const context = createContext();
  context.setInput("data", { value: 1 });
  const snapshot = context.snapshot();
  snapshot.input.data.value = 3;
  assert.equal(context.snapshot().input.data.value, 1);
});

test("isolates nested objects and arrays", () => {
  const context = createContext();
  const data = { items: [{ value: 1 }] };
  context.setNodeResult("calculate", data);
  data.items[0].value = 9;
  const snapshot = context.snapshot();
  snapshot.nodes.calculate.items[0].value = 8;
  assert.equal(context.snapshot().nodes.calculate.items[0].value, 1);
});

test("preserves circular references", () => {
  const context = createContext();
  const data = { name: "cycle" };
  data.self = data;
  context.setInput("data", data);
  const snapshot = context.snapshot().input.data;
  assert.equal(snapshot.name, "cycle");
  assert.equal(snapshot.self, snapshot);
  assert.notEqual(snapshot, data);
});

test("preserves Date, Map, and Set values", () => {
  const context = createContext();
  const date = new Date("2026-12-27T00:00:00.000Z");
  const map = new Map([["n", 1]]);
  const set = new Set([1, 2]);
  context.setInput("date", date);
  context.setInput("map", map);
  context.setInput("set", set);

  const snapshot = context.snapshot().input;
  assert.equal(snapshot.date instanceof Date, true);
  assert.equal(snapshot.date.toISOString(), date.toISOString());
  assert.equal(snapshot.map instanceof Map, true);
  assert.equal(snapshot.map.get("n"), 1);
  assert.equal(snapshot.set instanceof Set, true);
  assert.deepEqual([...snapshot.set], [1, 2]);
  assert.notEqual(snapshot.date, date);
  assert.notEqual(snapshot.map, map);
  assert.notEqual(snapshot.set, set);
});

test("distinguishes undefined values from missing keys", () => {
  const context = createContext();
  context.setInput("present", undefined);
  const snapshot = context.snapshot().input;
  assert.equal(Object.hasOwn(snapshot, "present"), true);
  assert.equal(snapshot.present, undefined);
  assert.equal(Object.hasOwn(snapshot, "missing"), false);
});

test("rejects non-cloneable data", () => {
  const context = createContext();
  assert.throws(() => context.setInput("fn", () => {}));
  assert.throws(() => context.setNodeResult("sym", Symbol("x")));
});

test("does not overwrite existing data when a write fails", () => {
  const context = createContext();
  context.setInput("value", { ok: true });
  assert.throws(() => context.setInput("value", () => {}));
  assert.deepEqual(context.snapshot().input.value, { ok: true });
});

test("rejects SharedArrayBuffer and nested shared views", () => {
  const context = createContext();
  const shared = new SharedArrayBuffer(4);
  const view = new Uint8Array(shared);

  assert.throws(() => context.setInput("sab", shared));
  assert.throws(() => context.setInput("view", view));
  assert.throws(() => context.setNodeResult("nested", { buf: shared }));
  assert.throws(() => context.setNodeResult("nestedView", { view }));
  assert.throws(() => context.setInput("list", [shared]));
});

test("stores special property names safely", () => {
  const context = createContext();
  context.setInput("constructor", "input-constructor");
  context.setInput("toString", "input-toString");
  context.setInput("__proto__", "input-proto");
  context.setNodeResult("constructor", "node-constructor");

  const snapshot = context.snapshot();
  assert.equal(Object.hasOwn(snapshot.input, "constructor"), true);
  assert.equal(snapshot.input.constructor, "input-constructor");
  assert.equal(snapshot.input.toString, "input-toString");
  assert.equal(snapshot.input.__proto__, "input-proto");
  assert.equal(snapshot.nodes.constructor, "node-constructor");
});

test("isolates data across different contexts", () => {
  const first = createContext();
  const second = createContext();
  first.setInput("value", { n: 1 });
  second.setInput("value", { n: 2 });
  first.snapshot().input.value.n = 9;
  assert.equal(first.snapshot().input.value.n, 1);
  assert.equal(second.snapshot().input.value.n, 2);
});

test("gives workflow and scope instances independent contexts", () => {
  const root = createWorkflowInstance("main.xml");
  const child = createScopeInstance(root, "process");

  assert.notEqual(root.context, child.context);
  root.context.setInput("value", 1);
  child.context.setInput("value", 2);

  assert.equal(Object.hasOwn(child.context.snapshot().input, "value"), true);
  assert.equal(child.context.snapshot().input.value, 2);
  assert.equal(root.context.snapshot().input.value, 1);

  child.context.setNodeResult("calculate", 3);
  assert.equal(Object.hasOwn(root.context.snapshot().nodes, "calculate"), false);
});

test("does not let a child context read parent data directly", () => {
  const root = createWorkflowInstance("main.xml");
  root.context.setInput("secret", 42);
  const child = createScopeInstance(root, "process");
  assert.equal(Object.hasOwn(child.context.snapshot().input, "secret"), false);
});

test("does not modify parent context when creating a scope", () => {
  const root = createWorkflowInstance("main.xml");
  root.context.setInput("value", { n: 1 });
  const before = root.context.snapshot();
  createScopeInstance(root, "process");
  assert.deepEqual(root.context.snapshot(), before);
});

test("isolates repeated scope instance contexts", () => {
  const root = createWorkflowInstance("main.xml");
  const first = createScopeInstance(root, "request");
  const second = createScopeInstance(root, "request");

  assert.notEqual(first.context, second.context);
  first.context.setInput("value", 1);
  second.context.setInput("value", 2);
  assert.equal(first.context.snapshot().input.value, 1);
  assert.equal(second.context.snapshot().input.value, 2);
});

test("isolates workflow instance contexts", () => {
  const first = createWorkflowInstance("main.xml");
  const second = createWorkflowInstance("main.xml");
  assert.notEqual(first.context, second.context);
  first.context.setInput("value", 1);
  assert.equal(Object.hasOwn(second.context.snapshot().input, "value"), false);
});

function assertWriteRejectedWithoutCorrupting(write) {
  const context = createContext();
  context.setInput("value", "previous");
  context.setNodeResult("node", "previous-node");

  assert.throws(() => write(context));
  assert.equal(context.snapshot().input.value, "previous");
  assert.equal(context.snapshot().nodes.node, "previous-node");
}

test("rejects getters that return SharedArrayBuffer", () => {
  const shared = new SharedArrayBuffer(4);
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setInput("value", {
      get buffer() {
        return shared;
      },
    });
  });
});

test("rejects getters that return SharedArrayBuffer-backed views", () => {
  const shared = new SharedArrayBuffer(4);
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setNodeResult("node", {
      get view() {
        return new Uint8Array(shared);
      },
    });
  });
});

test("rejects cross-realm SharedArrayBuffer", () => {
  const shared = vm.runInNewContext("new SharedArrayBuffer(4)");
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setInput("value", shared);
  });
});

test("rejects cross-realm maps that contain SharedArrayBuffer", () => {
  const data = vm.runInNewContext(
    'new Map([["value", new SharedArrayBuffer(4)]])',
  );
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setNodeResult("node", data);
  });
});

test("rejects shared WebAssembly.Memory", () => {
  const memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setInput("value", memory);
  });
});

test("rejects nested shared WebAssembly.Memory", () => {
  const memory = new WebAssembly.Memory({
    initial: 1,
    maximum: 1,
    shared: true,
  });
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setNodeResult("node", { memory });
  });
});

test("rejects SharedArrayBuffer-backed DataView", () => {
  const view = new DataView(new SharedArrayBuffer(4));
  assertWriteRejectedWithoutCorrupting((context) => {
    context.setInput("value", view);
  });
});

test("accepts getters that return ordinary cloneable data", () => {
  const context = createContext();
  context.setInput("value", {
    get payload() {
      return { n: 1 };
    },
  });
  assert.deepEqual(context.snapshot().input.value, { payload: { n: 1 } });
});

test("still preserves circular references after isolation checks", () => {
  const context = createContext();
  const data = { name: "cycle" };
  data.self = data;
  context.setNodeResult("node", data);
  const snapshot = context.snapshot().nodes.node;
  assert.equal(snapshot.self, snapshot);
});

test("isolates binary views while retaining offsets and shared backing within a value", () => {
  const context = createContext();
  const bytes = new Uint8Array(1024 * 1024);
  bytes[8] = 42;
  context.setInput("binary", [bytes, new DataView(bytes.buffer, 8, 1)]);
  bytes[8] = 0;
  const [copy, view] = context.snapshot().input.binary;
  assert.equal(view.getUint8(0), 42);
  assert.equal(view.buffer, copy.buffer);
  copy[8] = 1;
  assert.equal(context.snapshot().input.binary[0][8], 42);
});
