// Workspace-only transformer. Each explicit invocation of the operand owns its resources.
function element(name, attributes = {}, children = []) {
  return {
    type: "element", name, children,
    attributes: Object.entries(attributes).map(([name, value]) => ({ name, value })),
  };
}

const text = value => ({ type: "text", value });
export default { tags: {
  exercise(node) {
    return { ...node, name: "scope", children: [
      element("input", { name: "mode" }, [text("input.mode")]),
      element("step", { id: "driver", src: "./policy.mjs" }, [
        element("input", { name: "mode" }, [text("input.mode")]),
      ]),
      element("scope", { id: "operand" }, [
        element("input", { name: "mode" }), element("input", { name: "attempt" }), ...node.children,
      ]),
      element("output", {}, [text("nodes.driver")]),
    ] };
  },
} };
