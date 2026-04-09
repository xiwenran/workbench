import test from "node:test";
import assert from "node:assert/strict";

import { ExtensionRegistry } from "./extension-registry.js";

test("ExtensionRegistry registers a valid HTTP extension manifest", async () => {
  const registry = new ExtensionRegistry();

  await registry.register("http://localhost:4100", async () => ({
    id: "local-tools",
    name: "Local Tools",
    version: "0.1.0",
    operations: [
      {
        id: "clean-markdown",
        kind: "transform",
        title: "Clean Markdown"
      }
    ]
  }));

  const extensions = registry.list();
  assert.equal(extensions.length, 1);
  assert.equal(extensions[0]?.operations[0]?.kind, "transform");
});

test("ExtensionRegistry rejects invalid operation kinds", async () => {
  const registry = new ExtensionRegistry();

  await assert.rejects(
    registry.register("http://localhost:4200", async () => ({
      id: "broken-tools",
      name: "Broken Tools",
      version: "0.1.0",
      operations: [
        {
          id: "oops",
          kind: "unknown" as never,
          title: "Oops"
        }
      ]
    })),
    /invalid operation kind/i
  );
});
