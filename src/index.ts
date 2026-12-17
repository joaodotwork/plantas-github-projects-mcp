#!/usr/bin/env node

// Entry point (package.json `bin` and `main`): starts the server over stdio.
// Everything importable lives in src/server.ts (`createServer`) and
// src/tools/ (the tool registry); this file only runs.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, SERVER_VERSION } from "./server.js";

// Start the server
async function main() {
  // Throws here, before connecting, if two modules define the same tool name.
  const server = createServer();
  const transport = new StdioServerTransport();

  // Connect immediately — auth is deferred to first tool call
  // This prevents the server from blocking on device flow polling,
  // which would time out in Claude Code's ~2 min bash timeout.
  console.error(`GitHub Projects MCP Server v${SERVER_VERSION} starting...`);
  console.error("Auth will be resolved on first tool call.");

  await server.connect(transport);

  console.error("Connected to MCP client, listening for tool requests.");
}

main().catch((error) => {
  console.error("");
  console.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.error("❌ Fatal Error:");
  console.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.error(error);
  console.error("");
  process.exit(1);
});
