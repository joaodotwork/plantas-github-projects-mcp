import { describe, it, expect } from "vitest";
import fs from "fs";
import { fileURLToPath } from "url";
import { SERVER_VERSION } from "./server.js";
import { createToolRegistry } from "./tools/index.js";

const read = (relative: string) =>
  fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

describe("version", () => {
  it("SERVER_VERSION equals the version in package.json", () => {
    expect(SERVER_VERSION).toBe(JSON.parse(read("../package.json")).version);
  });

  it("CHANGELOG.md has an entry for the current version", () => {
    expect(read("../CHANGELOG.md")).toContain(`## ${SERVER_VERSION}`);
  });

  it("server.json matches package.json (MCP Registry listing)", () => {
    const pkg = JSON.parse(read("../package.json"));
    const server = JSON.parse(read("../server.json"));
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.packages[0].identifier).toBe(pkg.name);
    expect(server.packages[0].version).toBe(pkg.version);
    // The registry rejects descriptions longer than 100 characters.
    expect(server.description.length).toBeLessThanOrEqual(100);
  });
});

describe("README tool reference", () => {
  // The section between "## Tool reference" and the next second-level heading.
  const reference =
    read("../README.md").split(/^## Tool reference$/m)[1]?.split(/^## /m)[0] ?? "";
  // A reference row is a table row whose first cell is the tool name in backticks.
  const documented = [...reference.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
  const registered = createToolRegistry().definitions.map((tool) => tool.name);

  it("lists every registered tool exactly once, and nothing else", () => {
    expect([...documented].sort()).toEqual([...registered].sort());
  });

  it("states the registered tool count", () => {
    expect(read("../README.md")).toContain(`${registered.length} tools`);
  });
});
