// Seeds the public demo board used for the README recording.
// Usage: node demo/seed.mjs   (from the repo root, after `pnpm build`; needs a gh login with the project scope)
// It drives the server over stdio, so the demo data is created with the server's own tools.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const OWNER = "joaodotwork";
const REPO = "plantas-github-projects-mcp-demo";
const TITLE = "Plantas MCP demo board";

const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], stderr: "ignore" });
const client = new Client({ name: "demo-seed", version: "1" });
await client.connect(transport);

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
}

const existing = await call("list_projects", { owner: OWNER, query: TITLE, includeClosed: true });
if (existing.projects.some((p) => p.title === TITLE)) {
  throw new Error(`"${TITLE}" already exists (#${existing.projects.find((p) => p.title === TITLE).number}). Delete it first to reseed.`);
}

const project = await call("create_project", { owner: OWNER, title: TITLE });
const projectId = project.id ?? project.projectId ?? project.project?.id;
const number = project.number ?? project.project?.number;
console.log("project", number, projectId);

await call("update_project_settings", {
  projectId,
  public: true,
  shortDescription: "🌱 Sample board for the plantas-github-projects-mcp demo",
  readme: "Made-up houseplant chores, used to demo https://github.com/joaodotwork/plantas-github-projects-mcp",
});
await call("link_project_to_repository", { projectId, repository: `${OWNER}/${REPO}` });

// Two-week sprints; the first one contains today.
const day = 24 * 60 * 60 * 1000;
const iso = (d) => d.toISOString().slice(0, 10);
const start = new Date(Date.now() - 5 * day);
await call("create_iteration_field", {
  projectId, fieldName: "Sprint", duration: 14, startDate: iso(start),
  iterations: [
    { title: "Sprint 1", startDate: iso(start), duration: 14 },
    { title: "Sprint 2", startDate: iso(new Date(start.getTime() + 14 * day)), duration: 14 },
  ],
});
await call("create_project_field", {
  projectId, name: "Priority", dataType: "SINGLE_SELECT",
  options: [{ name: "High", color: "RED" }, { name: "Medium", color: "YELLOW" }, { name: "Low", color: "GREEN" }],
});

const issues = [
  { title: "Repot the monstera", body: "It has outgrown its pot. Needs a 30 cm pot and fresh soil.", type: "Task", status: "Todo", priority: "High" },
  { title: "Set up a watering schedule for the ferns", body: "They dry out over the weekend.", type: "Task", status: "Todo", priority: "Medium" },
  { title: "Yellow leaves on the lemon tree", body: "Lower leaves are turning yellow. Overwatering, or too little light?", type: "Bug", status: "Todo", priority: "High" },
  { title: "Build a seed tray shelf", body: "Three tiers, next to the south window.", type: "Feature", status: "In Progress", priority: "Medium", sprint: "Sprint 1" },
  { title: "Order tomato seeds for spring", body: "San Marzano and a cherry variety.", type: "Task", status: "Done", priority: "Low", sprint: "Sprint 1" },
  { title: "Prune the olive tree", body: "Wait until the last frost has passed.", type: "Task", status: "Todo", priority: "Low" },
];
for (const issue of issues) {
  const created = await call("create_issue", {
    owner: OWNER, repo: REPO, title: issue.title, body: issue.body, issueType: issue.type,
    projects: [{ owner: OWNER, number, status: issue.status }],
  });
  const fields = { Priority: issue.priority };
  if (issue.sprint) fields.Sprint = issue.sprint;
  await call("set_item_field_value", { owner: OWNER, projectNumber: number, issue: `${OWNER}/${REPO}#${created.number}`, fields });
  console.log(`#${created.number} ${issue.title} [${issue.status}]`);
}
await client.close();
console.log(`https://github.com/users/${OWNER}/projects/${number}`);
