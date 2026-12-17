import { describe, it, expect, vi } from "vitest";
import { projectTools } from "./projects.js";
import type { ToolContext } from "./registry.js";

function setup(responses: unknown[]) {
  const graphql = vi.fn();
  for (const response of responses) {
    if (response instanceof Error) graphql.mockRejectedValueOnce(response);
    else graphql.mockResolvedValueOnce(response);
  }
  return { graphql, ctx: { graphql } as unknown as ToolContext };
}

async function call(name: string, args: Record<string, unknown>, ctx: ToolContext) {
  const tool = projectTools.find((t) => t.definition.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args, ctx);
  return JSON.parse(result.content[0].text);
}

const OWNER = { repositoryOwner: { id: "U_1" } };
const CREATED = {
  createProjectV2: {
    projectV2: { id: "PVT_1", number: 7, title: "Roadmap", url: "https://github.com/users/o/projects/7" },
  },
};

describe("create_project", () => {
  it("creates a project with one mutation when no description is given", async () => {
    const { graphql, ctx } = setup([OWNER, CREATED]);
    const result = await call("create_project", { owner: "o", title: "Roadmap" }, ctx);
    expect(result).toEqual(CREATED.createProjectV2.projectV2);
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  // Found in the live run: the description was accepted and silently dropped,
  // because createProjectV2 has no field for it.
  it("stores the description as the short description with a second mutation", async () => {
    const { graphql, ctx } = setup([
      OWNER,
      CREATED,
      { updateProjectV2: { projectV2: { shortDescription: "What it is for" } } },
    ]);
    const result = await call(
      "create_project",
      { owner: "o", title: "Roadmap", description: "  What it is for " },
      ctx
    );
    expect(graphql.mock.calls[2][0]).toContain("updateProjectV2");
    expect(graphql.mock.calls[2][1]).toEqual({
      input: { projectId: "PVT_1", shortDescription: "What it is for" },
    });
    expect(result).toMatchObject({ id: "PVT_1", number: 7, shortDescription: "What it is for" });
  });

  it("still returns the project, with a warning, when the description cannot be set", async () => {
    const { ctx } = setup([OWNER, CREATED, new Error("too long")]);
    const result = await call(
      "create_project",
      { owner: "o", title: "Roadmap", description: "x" },
      ctx
    );
    expect(result).toMatchObject({ id: "PVT_1", shortDescription: null });
    expect(result.warning).toContain("too long");
    expect(result.warning).toContain("update_project_settings");
  });
});
