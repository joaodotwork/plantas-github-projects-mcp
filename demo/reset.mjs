// Puts the demo board back to its starting state before a re-recording.
// Usage: node demo/reset.mjs   (from the repo root, after `pnpm build`)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const OWNER = "joaodotwork";
const REPO = "plantas-github-projects-mcp-demo";
const TITLE = "Plantas MCP demo board";

const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], stderr: "ignore" });
const client = new Client({ name: "demo-reset", version: "1" });
await client.connect(transport);

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(`${name}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
}

const found = await call("list_projects", { owner: OWNER, query: TITLE });
const project = found.projects.find((p) => p.title === TITLE);
if (!project) throw new Error(`"${TITLE}" not found. Run demo/seed.mjs first.`);
const ref = { owner: OWNER, projectNumber: project.number };
const monstera = `${OWNER}/${REPO}#1`;

await call("set_item_field_value", { ...ref, issue: monstera, fields: { Status: "Todo" } });
await call("clear_item_field_value", { ...ref, issue: monstera, fields: ["Sprint"] });

const fields = await call("list_project_fields", ref);
const status = fields.fields.find((f) => f.name === "Status");
if (status.options.some((o) => o.name === "Blocked")) {
  await call("update_project_field", { ...ref, fieldName: "Status", removeOptions: ["Blocked"], confirmRemoval: true });
}
const item = await call("get_project_item", { ...ref, issue: monstera });
console.log("monstera:", item.item.fields.Status, "| sprint:", item.item.fields.Sprint ?? "none");
console.log("status options:", (await call("list_project_fields", ref)).fields.find((f) => f.name === "Status").options.map((o) => o.name).join(", "));
await client.close();
