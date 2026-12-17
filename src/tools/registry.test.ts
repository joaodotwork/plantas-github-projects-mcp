import { describe, it, expect } from "vitest";
import fs from "fs";
import { fileURLToPath } from "url";
import { jsonResult } from "../lib/result.js";
import { buildRegistry, type ToolEntry, type ToolModule } from "./registry.js";
import { createToolRegistry, PINNED_TOOL_ORDER, toolModules } from "./index.js";

const SNAPSHOT = fileURLToPath(
  new URL("./__fixtures__/tools-list.snapshot.json", import.meta.url)
);

function entry(name: string): ToolEntry {
  return {
    definition: { name, description: name, inputSchema: { type: "object", properties: {} } },
    handler: async () => jsonResult(name),
  };
}

describe("tool registry (real modules)", () => {
  // The fixture is the tools/list result captured over stdio from the server
  // as it was before the tools were split into modules (commit 3fb93fd).
  it("lists the original 20 tools byte-for-byte as before the refactor", () => {
    const snapshotText = fs.readFileSync(SNAPSHOT, "utf8");
    const snapshot = JSON.parse(snapshotText) as { tools: { name: string }[] };
    expect(snapshot.tools).toHaveLength(20);

    const registry = createToolRegistry();
    const original = registry.definitions.slice(0, snapshot.tools.length);

    // Same serialisation the fixture was written with: names, descriptions,
    // schemas, key order and tool order all have to match.
    expect(JSON.stringify({ tools: original }, null, 2) + "\n").toBe(snapshotText);
  });

  it("pins exactly the tools in the snapshot, in snapshot order", () => {
    const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, "utf8")) as {
      tools: { name: string }[];
    };
    expect([...PINNED_TOOL_ORDER]).toEqual(snapshot.tools.map((t) => t.name));
  });

  it("has a handler for every listed tool and no duplicate names", () => {
    const registry = createToolRegistry();
    const names = registry.definitions.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(toolModules.reduce((n, m) => n + m.length, 0));
    for (const name of names) {
      expect(typeof registry.get(name)?.handler).toBe("function");
    }
  });

  it("only auth_status opts out of authentication", () => {
    const optOut = createToolRegistry()
      .entries.filter((e) => e.requiresAuth === false)
      .map((e) => e.definition.name);
    expect(optOut).toEqual(["auth_status"]);
  });
});

describe("buildRegistry", () => {
  it("concatenates modules in order", () => {
    const a: ToolModule = [entry("a1"), entry("a2")];
    const b: ToolModule = [entry("b1")];
    const registry = buildRegistry([a, b]);
    expect(registry.definitions.map((d) => d.name)).toEqual(["a1", "a2", "b1"]);
    expect(registry.get("b1")).toBe(b[0]);
    expect(registry.get("nope")).toBeUndefined();
  });

  it("throws on a duplicate tool name across modules, naming it", () => {
    expect(() => buildRegistry([[entry("same"), entry("x")], [entry("same")]])).toThrow(
      /Duplicate tool name\(s\) in the registry: same\./
    );
  });

  it("throws on a duplicate tool name inside one module", () => {
    expect(() => buildRegistry([[entry("dup"), entry("dup")]])).toThrow(/dup/);
  });

  it("puts pinned tools first and the rest after, in module order", () => {
    const registry = buildRegistry(
      [[entry("new1"), entry("old2")], [entry("old1"), entry("new2")]],
      ["old1", "old2"]
    );
    expect(registry.definitions.map((d) => d.name)).toEqual([
      "old1",
      "old2",
      "new1",
      "new2",
    ]);
  });

  it("throws when the pinned order names a tool no module provides", () => {
    expect(() => buildRegistry([[entry("a")]], ["a", "ghost"])).toThrow(/ghost/);
  });
});
