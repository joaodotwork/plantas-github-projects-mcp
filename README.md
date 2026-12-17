# GitHub Projects MCP Server

A Model Context Protocol (MCP) server for automating GitHub Projects v2 workflows - create projects, milestones, issues, and iterations programmatically.

**Works with:** Claude Desktop (desktop app) and Claude Code (VS Code extension)

## Features

- ✅ **Create Projects**: Set up new GitHub Projects v2 boards
- ✅ **Create Milestones**: Organize work into milestones
- ✅ **Create Issues**: Bulk create issues with milestones and labels
- ✅ **Add to Projects**: Automatically add issues to project boards
- ✅ **Iteration Fields**: Create weekly/sprint iteration fields
- ✅ **Add/Update Iterations**: Add new iterations to existing fields or update existing ones
- ✅ **Safe Iteration Changes**: `dryRun` previews, disk-backed assignment snapshots, and per-iteration restore reporting
- ✅ **Assign Iterations**: Distribute issues across sprints
- ✅ **Sub-issue Management**: Add, remove, and reprioritize sub-issues
- ✅ **Update Status**: Change project item status with human-readable values
- ✅ **Project Status Updates**: Add and retrieve project-level status updates (On Track, At Risk, etc.)
- ✅ **Update Project**: Modify project settings like title, description, and visibility
- ✅ **Get Info**: Retrieve repository and project metadata

## Installation

### Prerequisites

- Node.js 22+
- **Recommended:** the [GitHub CLI](https://cli.github.com), logged in with the `project` scope (`gh auth login -s project,read:org`)
- **Or:** a GitHub token with `repo` and `project` scopes in an environment variable

### Quick Start (Recommended)

Use `npx` to run the server directly without installation:

```bash
npx -y @joaodotwork/plantas-github-projects-mcp
```

### Install as global npm package

```bash
npm install -g @joaodotwork/plantas-github-projects-mcp
```

### Build from source (Development)

```bash
git clone https://github.com/joaodotwork/plantas-github-projects-mcp.git
cd plants-github-projects-mcp
pnpm install
pnpm run build
```

## Configuration

### Authentication

The server looks for a credential in this order and uses the first one GitHub accepts:

1. Environment variables: `GITHUB_PROJECTS_MCP_TOKEN`, then `GITHUB_TOKEN`, then `GH_TOKEN`
2. The GitHub CLI: `gh auth token` (honours `GH_HOST`)
3. OAuth device flow, only when `GITHUB_CLIENT_ID` is set (legacy, opt-in)

#### Option A: GitHub CLI (recommended, no configuration)

```bash
gh auth login -s project,read:org
# already logged in but missing the scope:
gh auth refresh -s project,read:org
```

Nothing else to set. The server asks `gh` for its token when it needs one, keeps it in memory only, and re-reads it if GitHub answers 401, so a later `gh auth login` / `gh auth refresh` is picked up without restarting the server. `gh` is looked up on `PATH`, then in `/opt/homebrew/bin` and `/usr/local/bin`.

#### Option B: Token in an environment variable

```bash
export GITHUB_TOKEN=ghp_your_token_here   # needs repo + project scopes
```

Use `GITHUB_PROJECTS_MCP_TOKEN` to give this server a different token from the rest of your environment.

#### Option C: OAuth device flow (legacy)

```bash
export GITHUB_CLIENT_ID=your_oauth_app_client_id
```

Used only when no environment token and no `gh` login works. A tool call returns the verification URL, the code and its expiry immediately; authorize in the browser and call the tool again. The token is stored as plain JSON at `~/.config/github-projects-mcp/credentials.json` (file mode `0600`). An older `credentials.enc` is ignored.

#### Checking and fixing authentication

Authentication happens on the first tool call, so the server always starts and lists its tools. The `auth_status` tool reports the credential source, login, scopes and host (never the token). When no source works, the tool call returns one error listing each source tried, why it failed and the command that fixes it. Failures are not cached: run the fix and call the tool again.

### Configure Claude

**For Claude Code (CLI):**
```bash
# With the GitHub CLI login (no token to configure)
claude mcp add github-projects -- npx -y @joaodotwork/plantas-github-projects-mcp

# With a token
claude mcp add github-projects --env GITHUB_TOKEN=ghp_your_token_here -- npx -y @joaodotwork/plantas-github-projects-mcp
```

**For Gemini CLI:**
```bash
gemini mcp add github-projects npx -e GITHUB_TOKEN=ghp_your_token_here -- -y @joaodotwork/plantas-github-projects-mcp
```

**For Claude Desktop:** Add to `~/Library/Application Support/Claude/claude_desktop_config.json`

See [INSTALL.md](INSTALL.md) for detailed platform-specific instructions.

```json
{
  "mcpServers": {
    "github-projects": {
      "command": "npx",
      "args": ["-y", "@joaodotwork/plantas-github-projects-mcp"],
      "env": {
        "GITHUB_TOKEN": "ghp_your_token_here"
      }
    }
  }
}
```

### 3. Restart

**Claude Desktop:** Completely quit and reopen the app

**Claude Code:** Reload VS Code window (Cmd+Shift+P → "Developer: Reload Window")

## Available Tools

### `create_project`

Create a new GitHub Projects v2 board.

**Parameters:**
- `owner` (string, required): GitHub username or organization
- `title` (string, required): Project title
- `description` (string, optional): Project description

**Example:**
```typescript
{
  "owner": "joaodotwork",
  "title": "v1.0 Production Release",
  "description": "Sprint to ship v1.0"
}
```

**Returns:**
```json
{
  "id": "PVT_kwHOAwJiCM4BNC20",
  "number": 7,
  "title": "v1.0 Production Release",
  "url": "https://github.com/users/joaodotwork/projects/7"
}
```

---

### `create_milestone`

Create a milestone in a repository.

**Parameters:**
- `owner` (string, required): Repository owner
- `repo` (string, required): Repository name
- `title` (string, required): Milestone title
- `description` (string, optional): Milestone description
- `dueOn` (string, optional): Due date in ISO 8601 format

**Example:**
```typescript
{
  "owner": "joaodotwork",
  "repo": "dpds-arkiv",
  "title": "Epic 1: GitHub Metadata Workflow",
  "description": "Automate GitHub Projects sync (1 issue)"
}
```

**Returns:**
```json
{
  "id": "MI_kwDOPxqaGM4A3o8i",
  "number": 4,
  "title": "Epic 1: GitHub Metadata Workflow",
  "url": "https://github.com/joaodotwork/dpds-arkiv/milestone/4"
}
```

---

### `set_issue_milestone`

Set or change the milestone on an **existing** issue or pull request. `create_issue` can attach a milestone at creation time; this handles everything after that, including removing one.

**Parameters:**
- `owner` (string, required): Repository owner
- `repo` (string, required): Repository name
- `issueNumber` (number, required): Issue **or pull request** number
- `milestoneNumber` (number or null, required): Milestone number to assign, or `null` to clear the current milestone

**Example:**
```typescript
{
  "owner": "joaodotwork",
  "repo": "dpds-arkiv",
  "issueNumber": 80,
  "milestoneNumber": 4
}
```

**Returns:**
```json
{
  "type": "Issue",
  "number": 80,
  "url": "https://github.com/joaodotwork/dpds-arkiv/issues/80",
  "milestone": { "number": 4, "title": "Epic 1: GitHub Metadata Workflow" }
}
```

---

### `create_issue`

Create an issue with optional milestone, labels, and assignees.

**Parameters:**
- `owner` (string, required): Repository owner
- `repo` (string, required): Repository name
- `title` (string, required): Issue title
- `body` (string, required): Issue body (markdown)
- `milestoneNumber` (number, optional): Milestone number
- `labelIds` (string[], optional): Array of label IDs
- `assignees` (string[], optional): Array of usernames

**Example:**
```typescript
{
  "owner": "joaodotwork",
  "repo": "dpds-arkiv",
  "title": "Implement GitHub Projects Sync Workflow",
  "body": "**Epic:** GitHub Metadata Workflow\n...",
  "milestoneNumber": 4,
  "labelIds": ["LA_kwDOPxqaGM8AAAACVcj5iQ"],
  "assignees": ["joaodotwork"]
}
```

**Returns:**
```json
{
  "id": "I_kwDOPxqaGM6RkGzw",
  "number": 80,
  "title": "Implement GitHub Projects Sync Workflow",
  "url": "https://github.com/joaodotwork/dpds-arkiv/issues/80"
}
```

---

### `add_issue_to_project`

Add an issue to a Projects v2 board.

**Parameters:**
- `projectId` (string, required): Project node ID
- `issueId` (string, required): Issue node ID

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "issueId": "I_kwDOPxqaGM6RkGzw"
}
```

**Returns:**
```json
{
  "id": "PVTI_lAHOAwJiCM4BNC20zgXYZ..."
}
```

---

### `create_iteration_field`

Create an iteration field with weekly sprints. The field and its iterations are created in a single mutation, so a failure leaves nothing behind to clean up.

If a field of that name already exists but is **empty** — typically stranded by a failed create on an older version — it is adopted and configured, and the result carries `"adopted": true`. If it already holds iterations, the call is refused rather than reconfigured: replacing an iteration configuration regenerates every iteration ID and would detach all item assignments. Use `add_iteration` or `update_iteration` on a populated field.

**Parameters:**
- `projectId` (string, required): Project node ID
- `fieldName` (string, required): Field name (e.g., "Sprint")
- `duration` (number, required): Duration in days (typically 7)
- `startDate` (string, required): Start date (YYYY-MM-DD)
- `iterations` (array, required): Array of iteration definitions

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "fieldName": "Sprint",
  "duration": 7,
  "startDate": "2026-01-20",
  "iterations": [
    { "title": "Week 1", "startDate": "2026-01-20", "duration": 7 },
    { "title": "Week 2", "startDate": "2026-01-27", "duration": 7 },
    { "title": "Week 3", "startDate": "2026-02-03", "duration": 7 }
  ]
}
```

**Returns:**
```json
{
  "id": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
  "name": "Sprint",
  "configuration": {
    "iterations": [
      {
        "id": "bab3ba50",
        "title": "Week 1",
        "startDate": "2026-01-20",
        "duration": 7
      },
      ...
    ]
  }
}
```

---

### `assign_issue_to_iteration`

Assign an issue **or pull request** to a specific iteration. The item must already be on the board.

Identify the item either by number or by project item ID:

**Parameters:**
- `fieldId` (string, required): Iteration field ID
- `iterationId` (string, required): Iteration ID
- `owner` (string): Repository owner — required unless both `itemId` and `projectId` are given
- `repo` (string): Repository name — required when looking up by number
- `projectNumber` (number): Project number — required unless `projectId` is given
- `issueNumber` (number): Issue **or PR** number — required unless `itemId` is given
- `itemId` (string): Project item ID (`PVTI_...`) — skips the number lookup
- `projectId` (string): Project node ID (`PVT_...`) — skips the project lookup

**Example — by number (works for issues and PRs alike):**
```typescript
{
  "owner": "joaodotwork",
  "repo": "dpds-arkiv",
  "projectNumber": 7,
  "issueNumber": 80,
  "fieldId": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
  "iterationId": "bab3ba50"
}
```

**Example — by item ID (same escape hatch `update_item_status` offers):**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BUd_L",
  "itemId": "PVTI_lAHOAwJiCM4BNC20zgYd5tc",
  "fieldId": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
  "iterationId": "bab3ba50"
}
```

---

### `add_iteration`

Add a new iteration to an existing iteration field.

> **Assignments are preserved automatically.** GitHub has no per-iteration mutation — the whole configuration must be replaced, and that regenerates every iteration ID, detaching all item assignments. Both `add_iteration` and `update_iteration` snapshot every item→iteration value first and re-apply it by iteration title afterwards. The result includes `assignmentsRestored: { restored, failed, byIteration }` so a partial restore is visible rather than silent, and `byIteration` answers *restored to where* without a separate read of the board.

> **The snapshot is written to disk before the mutation.** Path is returned as `snapshotPath`, under `~/.config/github-projects-mcp/iteration-snapshots/`. The restore is one mutation per assigned item, so on a large board the window between "assignments detached" and "assignments restored" is minutes long; if the process dies inside it, the values are not recoverable from the API. Replay the file with [`restore_iteration_snapshot`](#restore_iteration_snapshot). If the snapshot cannot be written, the call fails **before** mutating anything.

> **Iteration titles must be unique.** Restore is keyed by title — the only identifier that survives the mutation — so a duplicate would silently reassign items to the wrong iteration. A call that would leave two iterations sharing a title is refused, naming the offender.

**Parameters:**
- `projectId` (string, required): Project node ID
- `fieldId` (string, required): Iteration field ID
- `title` (string, required): Iteration title (e.g., "Sprint 5")
- `startDate` (string, required): Start date (YYYY-MM-DD)
- `duration` (number, required): Duration in days (typically 7 or 14)
- `dryRun` (boolean, optional): Report what the call would do and mutate nothing

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "fieldId": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
  "title": "Phase 4: Production hardening",
  "startDate": "2026-02-10",
  "duration": 14
}
```

---

### `update_iteration`

Update an existing iteration's title, start date, or duration. Item assignments are preserved, the snapshot is written to disk first, and titles must stay unique — see the notes under [`add_iteration`](#add_iteration). Renaming is handled too: items on the renamed iteration are remapped to the new title rather than dropped, and `dryRun` reports the rename it detected so you can confirm the remap engaged.

**Parameters:**
- `projectId` (string, required): Project node ID
- `fieldId` (string, required): Iteration field ID
- `iterationId` (string, required): Iteration ID to update
- `title` (string, optional): New title
- `startDate` (string, optional): New start date (YYYY-MM-DD)
- `duration` (number, optional): New duration in days
- `dryRun` (boolean, optional): Report what the call would do and mutate nothing

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "fieldId": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
  "iterationId": "bab3ba50",
  "title": "Sprint 3 (extended)",
  "duration": 14
}
```

---

### `dryRun` on iteration changes

Both `add_iteration` and `update_iteration` accept `dryRun: true`. Nothing is mutated and no snapshot file is written; the two read queries run and the report comes back:

```jsonc
{
  "dryRun": true,
  "operation": "update_iteration",
  "fieldId": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
  "fieldName": "Sprint",
  // Current iterations, ids included.
  "iterationsBefore": [
    { "id": "bab3ba50", "title": "Phase 7: A", "startDate": "2026-08-17", "duration": 14 }
  ],
  // As they would be. No ids — every one is regenerated by the mutation.
  "iterationsAfter": [
    { "title": "Phase 7: B", "startDate": "2026-08-17", "duration": 14 }
  ],
  // Non-null when a title change is detected, so you can confirm the remap engaged.
  "rename": { "from": "Phase 7: A", "to": "Phase 7: B", "assignmentsRemapped": 1 },
  // Keyed by the titles the restore will use, post-remap.
  "assignments": { "total": 24, "byIteration": { "Phase 7: B": 1, "Phase 6": 23 } }
}
```

Diffing `assignments.byIteration` from the dry run against `assignmentsRestored.byIteration` from the real call is the strongest verification available without a transaction.

---

### `restore_iteration_snapshot`

Re-apply a snapshot written by `add_iteration` or `update_iteration`. Use it when a call reported entries under `assignmentsRestored.failed`, or when a call was interrupted before its restore finished. Idempotent — re-applying an assignment an item already has is a no-op.

**Parameters:**
- `snapshotPath` (string, required): Path from the `snapshotPath` field of an `add_iteration` or `update_iteration` response

**Example:**
```typescript
{
  "snapshotPath": "/Users/you/.config/github-projects-mcp/iteration-snapshots/PVT_kwHOAwJiCM4BNC20-2026-08-28T12-34-56-789Z.json"
}
```

Assignments are re-applied against the field's *current* iteration ids, read fresh — the ids in the snapshot are only there for a human reading the file.

---

### `add_subissue`

Add a sub-issue to a parent issue.

**Parameters:**
- `issueId` (string, required): Node ID of the parent issue
- `subIssueId` (string, optional): Node ID of the sub-issue
- `subIssueUrl` (string, optional): URL of the sub-issue
- `replaceParent` (boolean, optional): Replace parent issue if one already exists

**Example:**
```typescript
{
  "issueId": "I_kwDOPxqaGM6RkGzw",
  "subIssueId": "I_kwDOPxqaGM6RkHAB"
}
```

**Returns:**
```json
{
  "success": true,
  "message": "Sub-issue added successfully"
}
```

---

### `remove_subissue`

Remove a sub-issue from a parent issue.

**Parameters:**
- `issueId` (string, required): Node ID of the parent issue
- `subIssueId` (string, required): Node ID of the sub-issue to remove

**Example:**
```typescript
{
  "issueId": "I_kwDOPxqaGM6RkGzw",
  "subIssueId": "I_kwDOPxqaGM6RkHAB"
}
```

**Returns:**
```json
{
  "success": true,
  "message": "Sub-issue removed successfully"
}
```

---

### `reprioritize_subissue`

Reprioritize a sub-issue within a parent issue.

**Parameters:**
- `issueId` (string, required): Node ID of the parent issue
- `subIssueId` (string, required): Node ID of the sub-issue to reprioritize
- `afterId` (string, optional): ID of the sub-issue to be prioritized after
- `beforeId` (string, optional): ID of the sub-issue to be prioritized before

**Note:** Specify either `afterId` OR `beforeId`, not both.

**Example:**
```typescript
{
  "issueId": "I_kwDOPxqaGM6RkGzw",
  "subIssueId": "I_kwDOPxqaGM6RkHAB",
  "afterId": "I_kwDOPxqaGM6RkHCD"
}
```

**Returns:**
```json
{
  "success": true,
  "message": "Sub-issue reprioritized successfully"
}
```

---

### `update_item_status`

Update the status of a project item using human-readable status values.

**Parameters:**
- `projectId` (string, required): Project node ID
- `itemId` (string, required): Project item node ID
- `status` (string, required): Human-readable status (e.g., "Todo", "In Progress", "Done")

**Note:** The tool automatically finds the Status field and matches the status name (case-insensitive). It will show available options if the status is not found.

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "itemId": "PVTI_lAHOAwJiCM4BNC20zgXYZ...",
  "status": "In Progress"
}
```

**Returns:**
```json
{
  "success": true,
  "message": "Status updated to 'In Progress'",
  "itemId": "PVTI_lAHOAwJiCM4BNC20zgXYZ..."
}
```

---

### `update_project_settings`

Update project settings like title, description, README, or visibility.

**Parameters:**
- `projectId` (string, required): Project node ID
- `title` (string, optional): New project title
- `shortDescription` (string, optional): New short description
- `readme` (string, optional): New README content (markdown)
- `public` (boolean, optional): Set project visibility (true = public, false = private)

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "title": "Q1 2025 Product Launch",
  "shortDescription": "Sprint planning for v2.0 release",
  "public": true
}
```

**Returns:**
```json
{
  "success": true,
  "message": "Project settings updated successfully",
  "project": {
    "id": "PVT_kwHOAwJiCM4BNC20",
    "title": "Q1 2025 Product Launch",
    "shortDescription": "Sprint planning for v2.0 release",
    "public": true,
    "url": "https://github.com/users/joaodotwork/projects/7"
  }
}
```

---

### `get_repository_info`

Get repository ID, labels, and milestones.

**Parameters:**
- `owner` (string, required): Repository owner
- `repo` (string, required): Repository name

**Example:**
```typescript
{
  "owner": "joaodotwork",
  "repo": "dpds-arkiv"
}
```

**Returns:**
```json
{
  "id": "R_kgDOPxqaGA",
  "name": "dpds-arkiv",
  "labels": {
    "nodes": [
      { "id": "LA_kwDOPxqaGM8...", "name": "priority:high" },
      ...
    ]
  },
  "milestones": {
    "nodes": [
      { "id": "MI_kwDOPxqaGM4...", "number": 4, "title": "Epic 1..." },
      ...
    ]
  }
}
```

---

### `get_project_info`

Get project ID, fields, and iteration IDs.

**Parameters:**
- `owner` (string, required): Project owner
- `projectNumber` (number, required): Project number

**Example:**
```typescript
{
  "owner": "joaodotwork",
  "projectNumber": 7
}
```

**Returns:**
```json
{
  "id": "PVT_kwHOAwJiCM4BNC20",
  "title": "v1.0 Production Release",
  "number": 7,
  "fields": {
    "nodes": [
      {
        "id": "PVTIF_lAHOAwJiCM4BNC20zg8J544",
        "name": "Sprint",
        "dataType": "ITERATION",
        "configuration": {
          "iterations": [...]
        }
      },
      ...
    ]
  }
}
```

### `create_project_status_update`

Create a status update for a project board.

**Parameters:**
- `projectId` (string, required): Project node ID
- `status` (string, required): The status level (`INACTIVE`, `ON_TRACK`, `AT_RISK`, `OFF_TRACK`, `COMPLETE`)
- `body` (string, optional): Status update body (markdown)
- `startDate` (string, optional): Start date (YYYY-MM-DD)
- `targetDate` (string, optional): Target date (YYYY-MM-DD)

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "status": "ON_TRACK",
  "body": "Project is proceeding as planned. All milestones for this week are met."
}
```

---

### `get_project_status_updates`

Get recent status updates for a project.

**Parameters:**
- `projectId` (string, required): Project node ID
- `limit` (number, optional): Number of updates to retrieve (default: 5)

**Example:**
```typescript
{
  "projectId": "PVT_kwHOAwJiCM4BNC20",
  "limit": 3
}
```

## Usage Examples

### Example 1: Create Complete Sprint Setup

```typescript
// 1. Create project
const project = await create_project({
  owner: "joaodotwork",
  title: "v1.0 Production Release",
  description: "Sprint to ship v1.0"
});

// 2. Create milestones
const milestone1 = await create_milestone({
  owner: "joaodotwork",
  repo: "dpds-arkiv",
  title: "Epic 1: GitHub Metadata Workflow",
  description: "Automate GitHub Projects sync (1 issue)"
});

// 3. Get repository info (for label IDs)
const repoInfo = await get_repository_info({
  owner: "joaodotwork",
  repo: "dpds-arkiv"
});

// 4. Create issue
const issue = await create_issue({
  owner: "joaodotwork",
  repo: "dpds-arkiv",
  title: "Implement GitHub Projects Sync Workflow",
  body: "...",
  milestoneNumber: milestone1.number,
  labelIds: [repoInfo.labels.nodes[0].id],
  assignees: ["joaodotwork"]
});

// 5. Add issue to project
await add_issue_to_project({
  projectId: project.id,
  issueId: issue.id
});

// 6. Create iteration field
const iterationField = await create_iteration_field({
  projectId: project.id,
  fieldName: "Sprint",
  duration: 7,
  startDate: "2026-01-20",
  iterations: [
    { title: "Week 1", startDate: "2026-01-20", duration: 7 },
    { title: "Week 2", startDate: "2026-01-27", duration: 7 },
    { title: "Week 3", startDate: "2026-02-03", duration: 7 }
  ]
});

// 7. Assign issue to iteration
await assign_issue_to_iteration({
  owner: "joaodotwork",
  repo: "dpds-arkiv",
  projectNumber: project.number,
  issueNumber: issue.number,
  fieldId: iterationField.id,
  iterationId: iterationField.configuration.iterations[0].id
});
```

### Example 2: Bulk Create Issues

```typescript
const issues = [
  {
    title: "Issue 1",
    body: "Description...",
    milestoneNumber: 4
  },
  {
    title: "Issue 2",
    body: "Description...",
    milestoneNumber: 5
  }
];

for (const issueData of issues) {
  const issue = await create_issue({
    owner: "joaodotwork",
    repo: "dpds-arkiv",
    ...issueData
  });

  await add_issue_to_project({
    projectId: "PVT_kwHOAwJiCM4BNC20",
    issueId: issue.id
  });
}
```

## Troubleshooting

### "401 Unauthorized" Error

- Call the `auth_status` tool: it shows which credential is in use, its scopes, or why each source failed
- **GitHub CLI:** run `gh auth login -s project,read:org`, or `gh auth refresh -s project,read:org` if the `project` scope is missing
- **Token in an environment variable:** check it is valid and has `repo` and `project` scopes
- No restart is needed after fixing the login; the next tool call re-reads the credential

### "Issue not found in project" Error

- Ensure the issue has been added to the project first using `add_issue_to_project`
- Verify the `projectNumber` is correct

### MCP Server Not Loading

- Check Claude Desktop config file path
- Verify JSON syntax in config file
- Restart Claude Desktop completely
- Check logs: `~/Library/Logs/Claude/mcp*.log`

## Development

```bash
# Install dependencies (this project uses pnpm)
pnpm install

# Build
pnpm run build

# Watch mode
pnpm run dev

# Run tests
pnpm test

# Type-check everything, including tests
# (the build compiles tsconfig.build.json, which excludes *.test.ts so
#  tests are not published to npm — this checks them anyway)
pnpm run typecheck

# Test locally
node dist/index.js
```

CI runs build, typecheck, and tests on every push and pull request across Node 22 and 24,
and fails if `package-lock.json` or `yarn.lock` reappears alongside `pnpm-lock.yaml`.

## License

MIT

## Author

João Doria de Souza ([@joaodotwork](https://github.com/joaodotwork))

---

**Built with the MCP SDK** - Model Context Protocol for Claude Desktop
