# GitHub Projects MCP Server

A Model Context Protocol (MCP) server for GitHub Projects v2: read boards and their field values, manage items, fields, views, iterations and project settings, and create and edit the issues that sit on them.

![Claude Code reading the demo board, moving an issue into the current sprint, and adding a Status option with a dry run first](https://raw.githubusercontent.com/joaodotwork/plantas-github-projects-mcp/main/demo/demo.gif)

*A live Claude Code session on the public [demo board](https://github.com/users/joaodotwork/projects/31). The data lives in [plantas-github-projects-mcp-demo](https://github.com/joaodotwork/plantas-github-projects-mcp-demo); the recording is scripted in [`demo/demo.tape`](demo/demo.tape).*

It runs over stdio and works with any MCP client (Claude Code, Claude Desktop, Gemini CLI, ...). Version 2.0.0 exposes 68 tools; see the [tool reference](#tool-reference). Changes between versions are in [CHANGELOG.md](CHANGELOG.md).

## Features

- ✅ **Authentication through the GitHub CLI**: no token to configure, no restart after logging in again
- ✅ **Read**: list projects, items with their field values, fields, views, sub-issues, issue types
- ✅ **Items**: add issues and pull requests, set and clear any field by name, archive, delete, reorder, draft issues
- ✅ **Fields**: create, rename and delete custom fields, edit select options without losing item values
- ✅ **Iterations**: create iteration fields, add and update iterations with assignments preserved
- ✅ **Project administration**: close, reopen, copy, delete, templates, repository and team links, views, collaborators, status updates
- ✅ **Issues**: create with labels, type, parent and board placement in one call; update, close, label, assign, set type and milestone, sub-issues, blocked-by
- ✅ **Safety**: `dryRun` previews, `confirm` on destructive tools, disk-backed snapshots before changes that can detach item values

## Quick start

Requirements: Node.js 22 or later, and the [GitHub CLI](https://cli.github.com) (`gh`).

**1. Log in with the GitHub CLI, including the `project` scope**

```bash
gh auth login -s project,read:org

# already logged in, but without the project scope:
gh auth refresh -s project,read:org
```

**2. Add the server to your MCP client, with no `env` block**

Claude Code:

```bash
claude mcp add github-projects -- npx -y @joaodotwork/plantas-github-projects-mcp
```

Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS), or any client that takes a JSON server definition:

```json
{
  "mcpServers": {
    "github-projects": {
      "command": "npx",
      "args": ["-y", "@joaodotwork/plantas-github-projects-mcp"]
    }
  }
}
```

Gemini CLI:

```bash
gemini mcp add github-projects npx -- -y @joaodotwork/plantas-github-projects-mcp
```

**3. Check it**

Reload the client so it starts the server (a client only reads its MCP configuration at startup), then call the `auth_status` tool. It should report `"source": "gh"`, your login, and a `scopes` list that contains `project`.

[INSTALL.md](INSTALL.md) has per-client detail and the steps for upgrading from 1.x.

## Authentication

### How a credential is resolved

Nothing is resolved at startup: the server always starts and lists its tools. On a tool call it looks for a credential in this order and uses the first one that GitHub accepts and that has the `project` scope:

1. `GITHUB_PROJECTS_MCP_TOKEN`
2. `GITHUB_TOKEN`
3. `GH_TOKEN`
4. The GitHub CLI: the output of `gh auth token`
5. The OAuth device flow, only when `GITHUB_CLIENT_ID` is set

Each candidate is validated with a `viewer { login }` query, and its scopes are read from the `X-OAuth-Scopes` response header. What happens next depends on the answer:

- **Accepted, with the `project` scope**: the credential is used and kept in memory for later calls.
- **Rejected (401), refused (403, SSO, rate limit) or missing the `project` scope**: the server moves on to the next source. An environment token that has expired therefore does not block a working `gh` login.
- **GitHub unreachable (network error, timeout, 5xx)**: resolution stops with a network error. The credential is not treated as bad.
- **Token that reports no scopes** (fine-grained personal access tokens, GitHub App tokens): accepted without a scope check. Whether it can reach a given project then depends on the permissions it was created with.
- **Token with `read:project` but not `project`**: accepted with a warning in `auth_status`. Read tools work; tools that modify projects fail.

Only a validated credential is cached, and only in memory. A failure is never cached: every call that finds no working credential walks the whole list again. Fixing the login outside the server takes effect on the next tool call, without restarting the server or the client.

If GitHub answers 401 to a later API call (for example because the token was revoked), the server drops the cached credential, resolves again from the top of the list, and retries the call once.

### GitHub CLI (recommended)

- The server runs `gh auth token` (with `--hostname $GH_HOST` when `GH_HOST` is set) and reads the token from its output. The token is held in memory only: it is never written to disk and never logged.
- `gh` is looked up on `PATH`, then at `/opt/homebrew/bin/gh` and `/usr/local/bin/gh`, because clients launched from the Dock or a launcher often have a `PATH` without Homebrew. If `gh` is installed somewhere else and is not on the `PATH` the client gives the server, use an environment token instead.
- `gh` is given 5 seconds to answer.
- `GH_TOKEN`, `GITHUB_TOKEN` and the enterprise token variables are removed from the environment of the `gh` child process, so this step always returns the login `gh` has stored, not an echo of the environment.
- The server checks for the `project` scope. `read:org` is requested alongside it for organization-owned projects and teams.

### Other ways to authenticate

#### Token in an environment variable

Set one of the three variables in the server's environment:

```bash
claude mcp add github-projects \
  --env GITHUB_PROJECTS_MCP_TOKEN=ghp_your_token_here \
  -- npx -y @joaodotwork/plantas-github-projects-mcp
```

```json
{
  "mcpServers": {
    "github-projects": {
      "command": "npx",
      "args": ["-y", "@joaodotwork/plantas-github-projects-mcp"],
      "env": { "GITHUB_PROJECTS_MCP_TOKEN": "ghp_your_token_here" }
    }
  }
}
```

- A classic personal access token needs the `project` scope. Add `repo` for the tools that create or edit issues, labels and milestones, and `read:org` for organization projects.
- `GITHUB_PROJECTS_MCP_TOKEN` is read first, so it can give this server a different token from the `GITHUB_TOKEN` or `GH_TOKEN` the rest of your environment uses.
- A token in the client's configuration is fixed until you edit that configuration. When it expires or is revoked, the server falls through to `gh` if `gh` is logged in; otherwise replace the token and reload the client.

#### OAuth device flow (opt-in)

The device flow is used only when `GITHUB_CLIENT_ID` is set and no environment token or `gh` login works. It needs a GitHub OAuth App with "Enable Device Flow" switched on; `GITHUB_CLIENT_ID` is that app's client ID.

- The first tool call returns a verification URL, a code and the time the code expires. Authorize in the browser, then call the tool again. The call does not wait for you: polling happens in the background, and a code that has expired is replaced by a new one on the next call.
- The requested scopes are `read:project`, `project` and `repo`.
- The token is stored as plain JSON in `~/.config/github-projects-mcp/credentials.json`, file mode `0600` in a `0700` directory (a directory that already exists is tightened to `0700` when the token is saved). It is not encrypted.
- OAuth App tokens do not expire and have no refresh token. If the stored token is revoked, the next call starts a new device flow.
- The device flow is supported for github.com only, not for a `GH_HOST` that points elsewhere.
- `GITHUB_CLIENT_SECRET` is not read. The `credentials.enc` and `config.json` files written by 1.x are ignored: never read, migrated or deleted.

#### GitHub Enterprise Server

Set `GH_HOST` to the hostname (for example `GH_HOST=github.example.com`). The server then uses `https://<host>/api/graphql` and `https://<host>/api/v3`, asks `gh` for that host's token, and validates environment tokens against that host.

## Troubleshooting

### Start with `auth_status`

`auth_status` takes no arguments, re-checks the credential on every call, and never returns the token. When authentication works it returns:

```json
{
  "authenticated": true,
  "source": "gh",
  "login": "octocat",
  "scopes": ["gist", "project", "read:org", "repo"],
  "host": "github.com",
  "warnings": []
}
```

`source` is the name of the environment variable that supplied the token, `gh`, or `device-flow`. `scopes` is `null` for tokens that do not report scopes.

### When no credential works

`auth_status`, and any other tool, returns one error that lists every source in the order it was tried, why each failed, and the command that fixes it:

```text
GitHub authentication failed for github.com. Sources tried, in order:
1. GITHUB_PROJECTS_MCP_TOKEN: not set
2. GITHUB_TOKEN: not set
3. GH_TOKEN: not set
4. gh CLI (`gh auth token`): not logged in to github.com (<first line of gh's own error>)
5. Device flow (GITHUB_CLIENT_ID): disabled (GITHUB_CLIENT_ID not set)

Fix: run `gh auth login -s project,read:org` in a terminal, then call the tool again.
Nothing is cached: credentials are re-read on the next call.
```

The reason on each line tells the cases apart:

| Line says | Meaning | Fix |
|---|---|---|
| `not set` | The variable is empty or absent | Nothing to do, unless you meant to set it |
| `same token as <VARIABLE>` | Two variables hold the same token; it is tried once | Nothing to do |
| `token rejected by GitHub (401 Bad credentials: wrong, revoked or expired)` | The token is no longer valid | Replace it, or remove it and rely on `gh` |
| `token is valid (login ...) but lacks the project scope (scopes: ...)` | Right account, missing scope | `gh auth refresh -s project,read:org`, or a new token with `project` |
| `GitHub refused the token (HTTP 403: ...)` | SSO authorization, rate limit or similar | Clear the cause named in the message; if you cannot, `gh auth login -s project,read:org` |
| `not logged in to <host> (...)` | `gh` has no login for that host | `gh auth login -s project,read:org` |
| `GitHub CLI not installed (gh not found on PATH, ...)` | `gh` is not where the server looks | Install it, or use an environment token |
| `` `gh auth token` did not answer within 5 s `` | `gh` hung | Check that `gh auth token` works in a terminal |
| `disabled (GITHUB_CLIENT_ID not set)` | The device flow is off, which is the default | Nothing to do |

After a fix, call the tool again. There is nothing to restart.

### Other messages

- **`Network error: could not reach github.com to validate the credential from ...`**: GitHub could not be reached. The credential was not rejected; check the connection and call again.
- **`GitHub device-flow authorization still pending: ...`**: the device flow is waiting for the browser step. Open the URL, enter the code, and call the tool again.
- **`GitHub rejected the credential (401) again after re-reading it.`**: the API refused a credential that had just passed validation. Run `gh auth status` and call `auth_status`.
- **A read tool works but a write fails with a permission error**: check `warnings` in `auth_status` (a `read:project` token), and that your account has write access to the project.
- **The tools do not appear in the client**: the server did not start. Check that `npx` and Node.js 22+ are on the client's `PATH`, that the configuration is valid JSON, and the client's MCP log (Claude Desktop: `~/Library/Logs/Claude/mcp*.log`). The server logs each tool call (name, arguments and a preview of the result) to stderr; tokens are never logged.
- **`Issue not found in project`** and similar: the issue or pull request is not on that board yet. Add it with `add_item_to_project`.

## Conventions

These apply across the tool reference below. The tools that existed before 2.0.0 keep their original inputs, so some of them accept only one of the forms described here; the reference shows which.

### Addressing a project

- `projectId`: the project node ID (`PVT_...`), or
- `owner` + `projectNumber`: the login of the user or organization that owns the project, and the number from the project URL (`.../projects/7`).

`list_projects` returns both for every project. Tools marked "project" in the reference accept either form. Tools marked "`projectId`" need the node ID.

### Addressing a project item

- `itemId`: the project item node ID (`PVTI_...`); the project is read from the item, or
- `issue` together with the project: the issue or pull request as `owner/repo#123` or its URL, plus `projectId` or `owner` + `projectNumber`. `owner` may be left out when the project number is unambiguous.

Tools marked "item" in the reference accept either form. Draft issues have no issue reference, so they are addressed by `itemId` (or by their `DI_...` content ID where noted).

### Addressing an issue or pull request

- `issue`: `owner/repo#123` or the issue or pull request URL (any host, so GitHub Enterprise URLs work), or
- `owner` + `repo` + `issueNumber`.

Tools marked "issue" in the reference accept either form, and accept pull requests unless the description says "issues only". Inputs that name a second issue (`parentIssue`, `blockedBy`, `duplicateOf`) also accept a bare number, meaning an issue in the same repository.

### Names instead of IDs

The tools added in 2.0.0 take names: field names, option names, iteration titles, label names, issue type names, user logins, `org/team-slug`. Names match case-insensitively. An unknown name fails before anything is written, with the list of valid choices.

### `dryRun`

`dryRun: true` resolves every name and ID, reports what the call would do, and changes nothing. It is supported by:

- every tool in the Items group, where it returns the IDs and the mutation that would be sent;
- `update_project_field`, where it returns the options that would be kept, added, renamed, updated and removed, the order before and after, and how many items hold each option;
- `add_iteration` and `update_iteration`, where it returns the iterations before and after and the assignments that would be snapshotted and restored. See [Iterations](#iterations).

### `confirm`

Tools that delete something do nothing unless `confirm: true` is passed. Without it, the call returns a description of what would be deleted and a hint, so the first call doubles as a preview. This applies to `delete_item`, `delete_project_field`, `delete_project_view`, `delete_project_status_update`, `delete_project_workflow` and `delete_project`.

- `delete_project` also needs `confirmTitle`, set to the project's exact title.
- `update_project_field` needs `confirmRemoval: true` to remove a select option that items currently hold.

### Pagination

The list tools that page (`list_projects`, `list_project_items`, `list_sub_issues`) share these inputs:

| Input | Meaning |
|---|---|
| `limit` | Page size, 1 to 100 |
| `after` | Cursor to continue from: the `endCursor` of the previous call |
| `all` | Follow the cursor and return everything, up to `maxItems` |
| `maxItems` | Cap for `all: true` (default 500) |

A result carries `endCursor` and `hasNextPage`. When `all: true` stops at `maxItems`, the result has `truncated: true` and an `endCursor` to continue from. `list_project_fields` and `list_project_views` return everything in one call.

### Snapshots

Two kinds of change can detach values from items, so the server writes a snapshot to disk before making them and returns its path as `snapshotPath`:

| Change | Snapshot directory | Replay with |
|---|---|---|
| `add_iteration`, `update_iteration` | `~/.config/github-projects-mcp/iteration-snapshots/` | `restore_iteration_snapshot` |
| `update_project_field` when options change | `~/.config/github-projects-mcp/field-snapshots/` | `restore_field_snapshot` |

In both cases the call fails before mutating anything if the snapshot cannot be written, the values are checked or re-applied after the mutation, and the restore tools are idempotent. Snapshot files are not deleted by the server.

Archived items are part of both snapshots. GitHub refuses to set a field on an archived item, so a restore unarchives such an item, sets the value and archives it again; the result counts these (`rearchived`, or `restoredViaUnarchive` in `update_project_field`).

**A restore is verified.** An accepted write is not taken as proof: after writing the values back, the server reads the written items again and compares them with the snapshot. A value that is not there is written again, at most twice, with a one second pause before each retry. This applies to `add_iteration`, `update_iteration`, `restore_iteration_snapshot`, `restore_field_snapshot` and the restore step of `update_project_field`. The restore report says what happened:

| Field | Meaning |
|---|---|
| `restored` | Writes the API accepted and the read did not contradict |
| `verified` | Of those, how many the read confirmed on the item. Equal to `restored` unless the read itself failed |
| `retried` | Values that were missing at the first check and were written again |
| `failed` | Values that are not in place: the API refused the write, the iteration or option no longer exists, or the value was still missing after the retries. Each entry has a `reason`, which names the snapshot file to replay when a replay can help |
| `unverified`, `verificationError` | Present only when the verifying read failed: the writes were accepted but could not be checked |

When every value is in place at the first check, the verification costs one extra read (one per 100 items) and no pause. It narrows the window in which a lost value goes unnoticed; it cannot rule out a value that disappears after the check, so on a board that matters compare the result with a fresh `list_project_items`.

## Tool reference

68 tools, grouped by area. The source file for each group is given in its heading. Inputs marked with `*` are required; "project", "item" and "issue" refer to the forms in [Conventions](#conventions).

### Authentication (`src/tools/auth.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `auth_status` | Shows the credential source, login, scopes, host and warnings. Re-checks on every call; never returns the token. Works without a credential, so it can diagnose a broken login. | none |

### Reading (`src/tools/read.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `list_projects` | Lists the projects of a user or organization, or of the authenticated user: number, title, id, url, closed, public, description, item count. With a text `query` and `includeClosed: true` it searches open and closed projects separately and merges them, so `after` is not available in that combination. | `owner`, `query`, `includeClosed`, pagination |
| `list_project_items` | Lists the items on a board with their field values as a plain object keyed by field name. Filters on the server with the project filter syntax. | project, `query`, `status`, `iteration`, `iterationId`, `archived` (`exclude`, `include`, `only`), `orderDirection`, `includeBody`, pagination |
| `get_project_item` | Returns one item with all its field values and its body. | item, `includeBody` |
| `list_project_fields` | Lists every field with id, name and data type; select fields with their options, iteration fields with their iterations. | project |
| `list_project_views` | Lists the views: id, name, number, layout, filter, visible fields, grouping and sorting. | project |
| `list_sub_issues` | Lists the sub-issues of an issue with state, assignees, type and progress, plus the issue's own parent. | issue (issues only), pagination |
| `list_issue_types` | Lists the issue types available to a repository, or to an organization when `repo` is omitted. | `owner`*, `repo` |

### Projects (`src/tools/projects.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `create_project` | Creates a private project. Returns its ID, number and URL. A `description` is stored as the short description with a second call, because GitHub's create mutation has no field for it. | `owner`*, `title`*, `description` |
| `get_project_info` | Returns the project ID, field IDs and iteration IDs. `list_project_fields` returns the same information with select options, and pages past the first 100 fields. | `owner`*, `projectNumber`* |
| `update_project_settings` | Changes the title, short description, README or visibility. | `projectId`*, `title`, `shortDescription`, `readme`, `public` |
| `add_issue_to_project` | Adds an issue to a board by node ID. `add_item_to_project` does the same by reference and for pull requests. | `projectId`*, `issueId`* |
| `create_project_status_update` | Posts a status update on the project. | `projectId`*, `status`* (`INACTIVE`, `ON_TRACK`, `AT_RISK`, `OFF_TRACK`, `COMPLETE`), `body`, `startDate`, `targetDate` |
| `get_project_status_updates` | Returns the most recent status updates. | `projectId`*, `limit` |

### Project administration (`src/tools/project-admin.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `close_project` | Closes a project. It keeps its items, fields and views. | project |
| `reopen_project` | Reopens a closed project. | project |
| `delete_project` | Permanently deletes a project. Issues and pull requests stay; draft issues are lost. | project, `confirm`, `confirmTitle` |
| `copy_project` | Copies a project's structure (fields with their options and iterations, views, workflows) into a new private project, optionally with its draft issues and their field values. Workflows arrive disabled. Issues, pull requests, the short description, the README and draft assignees are not copied. The copy is filled in after the call returns, so `itemCount` in the result can still be 0. | project, `title`*, `targetOwner`, `includeDraftIssues` |
| `mark_project_as_template` | Marks an organization-owned project as a template. | project |
| `unmark_project_as_template` | Stops an organization-owned project from being a template. | project |
| `link_project_to_repository` | Links a project to a repository, so it appears on the repository's Projects tab. | project, `repository`* (`owner/repo`) |
| `unlink_project_from_repository` | Removes that link. Items stay on the project. | project, `repository`* |
| `link_project_to_team` | Links a project to an organization team. | project, `team`* (`org/team-slug`) |
| `unlink_project_from_team` | Removes that link. | project, `team`* |
| `create_project_view` | Creates a view with a name, a layout and optionally a filter and visible fields. | project, `name`*, `layout` (`TABLE`, `BOARD`, `ROADMAP`), `filter`, `visibleFields` |
| `update_project_view` | Changes a view's name, layout, filter or visible fields. `filter: ""` clears the filter. | `viewId`, or project + `viewNumber`; `name`, `layout`, `filter`, `visibleFields` |
| `delete_project_view` | Deletes a view. Items are not affected. | `viewId`, or project + `viewNumber`; `confirm` |
| `update_project_status_update` | Edits an existing status update. | `statusUpdateId`*, `status`, `body`, `startDate`, `targetDate` |
| `delete_project_status_update` | Deletes a status update. | `statusUpdateId`*, `confirm` |
| `update_project_collaborators` | Grants, changes or removes direct access for users and teams. Collaborators not listed are left as they are. | project, `collaborators`*: array of `{ user or team, role }`, role one of `NONE`, `READER`, `WRITER`, `ADMIN` (`NONE` removes access) |
| `list_project_workflows` | Lists the built-in automation workflows with their IDs and whether each is enabled. | project |
| `delete_project_workflow` | Deletes a workflow. It cannot be recreated through the API. | `workflowId`* (`PWF_...`), `confirm` |

### Fields (`src/tools/fields.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `create_project_field` | Creates a custom field of type `TEXT`, `NUMBER`, `DATE`, `SINGLE_SELECT` or `MULTI_SELECT`. Returns the field ID and option IDs. For an iteration field use `create_iteration_field`. | project, `name`*, `dataType`*, `options` (array of `{ name, color, description }`, required for select types) |
| `update_project_field` | Renames a field, or edits the options of a select field, Status included: add, rename, recolor, re-describe, remove, reorder. Existing options keep their IDs; item values are snapshotted first, checked afterwards and restored if any were lost. | project, `fieldId` or `fieldName`, `name`, `addOptions`, `updateOptions`, `removeOptions`, `optionOrder`, `confirmRemoval`, `dryRun` |
| `delete_project_field` | Deletes a custom field and every item's value for it. Built-in fields cannot be deleted: the preview says so, and for Status (which the API cannot tell from a custom single-select) it warns by name. | project, `fieldId` or `fieldName`, `confirm` |
| `restore_field_snapshot` | Re-applies a snapshot written by `update_project_field`, by option name. It overwrites later edits to the recorded items. | `snapshotPath`* |

### Iterations (`src/tools/iterations.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `create_iteration_field` | Creates an iteration field with its iterations in one mutation. Iterations already in the past are returned under `completedIterations`. | `projectId`*, `fieldName`*, `duration`*, `startDate`*, `iterations`* (array of `{ title, startDate, duration }`) |
| `add_iteration` | Adds an iteration to an existing field, preserving item assignments. | `projectId`*, `fieldId`*, `title`*, `startDate`*, `duration`*, `dryRun` |
| `update_iteration` | Changes an iteration's title, start date or duration, preserving item assignments. | `projectId`*, `fieldId`*, `iterationId`*, `title`, `startDate`, `duration`, `dryRun` |
| `assign_issue_to_iteration` | Assigns an issue or pull request to an iteration by iteration ID. `set_item_field_value` does the same by iteration title. | `fieldId`*, `iterationId`*, and either `itemId` + `projectId`, or `owner` + `repo` + `issueNumber` + `projectNumber` |
| `restore_iteration_snapshot` | Re-applies a snapshot written by `add_iteration` or `update_iteration`. | `snapshotPath`* |

### Items (`src/tools/items.ts`)

Every tool in this group accepts `dryRun`.

| Tool | What it does | Key inputs |
|---|---|---|
| `add_item_to_project` | Adds an issue or pull request to a project, optionally setting field values in the same call. Adding something already on the project returns the existing item. | project, `issue` or `contentId`, `fields` |
| `set_item_field_value` | Sets one or more field values by field name: text, number, date, single select, multi select, iteration. | item, `field` + `value`, or `fields` (object of name to value) |
| `clear_item_field_value` | Empties one or more fields. Clearing Assignees, Labels or Milestone changes the underlying issue, not only the project. | item, `field` or `fields` (array of names) |
| `archive_item` | Archives an item. It keeps its field values, but GitHub refuses to change them until it is unarchived. Archiving an archived item returns `changed: false`. | item |
| `unarchive_item` | Restores an archived item. | item |
| `delete_item` | Removes an item from a project. The issue or pull request is untouched; a draft issue is deleted for good. | item, `confirm` |
| `move_item` | Repositions an item after another item, or to the top when neither `afterId` nor `afterIssue` is given. | item, `afterId` or `afterIssue` |
| `create_draft_issue` | Creates a draft issue in a project, optionally with assignees and field values. | project, `title`*, `body`, `assignees`, `fields` |
| `update_draft_issue` | Changes a draft's title, body or assignees. `assignees` replaces the whole list. | `itemId` or `draftIssueId`, `title`, `body`, `assignees` |
| `convert_draft_to_issue` | Converts a draft into an issue in a repository. The item keeps its field values. Cannot be undone. | `itemId` or `draftIssueId`, `repository`* (`owner/repo`) |

Values accepted by `fields` and `value`: a string for text, a number for number, `"yyyy-mm-dd"` for date, an option name for single select, an array of option names for multi select, and an iteration title, `"@current"` or `"@next"` for iteration. Title, assignees, labels, milestone and repository belong to the issue, not to the project, and are rejected with a pointer to the tool that sets them.

### Status (`src/tools/status.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `update_item_status` | Sets the Status field of an item by option name, matched case-insensitively. An unknown status fails with the available options. `set_item_field_value` covers this and every other field. | `projectId`*, `itemId`*, `status`* |

### Issues (`src/tools/issues.ts`, `src/tools/issue-meta.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `create_issue` | Creates an issue, optionally with a milestone, labels, assignees, issue type, parent issue and placement on one or more boards. | `owner`*, `repo`*, `title`*, `body`*, `milestoneNumber`, `labels` (names), `labelIds`, `assignees`, `issueType`, `parentIssue`, `projects` (array of `{ owner, number, status }`) |
| `update_issue` | Changes the title, body or state of an issue or pull request. Closes an issue with a reason, or reopens it. | issue, `title`, `body`, `state` (`open`, `closed`), `stateReason` (`completed`, `not_planned`, `duplicate`), `duplicateOf` |
| `set_issue_type` | Sets or clears the issue type by name. Issues only. | issue, `type`* (a type name, or `null` to clear) |
| `add_labels` | Adds labels by name. Existing labels are kept. Reports `added` and `alreadyPresent`. | issue, `labels`*, `createMissing` |
| `remove_labels` | Removes labels by name. Other labels are kept. Reports `removed` and `notPresent`. | issue, `labels`* |
| `set_labels` | Replaces all labels. An empty array removes every label. | issue, `labels`*, `createMissing` |
| `add_assignees` | Assigns users by login. Existing assignees are kept. Reports `added` and `alreadyPresent`. | issue, `assignees`* |
| `remove_assignees` | Unassigns users by login. Reports `removed` and `notPresent`. | issue, `assignees`* |
| `add_blocked_by` | Marks an issue as blocked by another issue. Returns everything it is blocked by. Idempotent: an existing blocker gives `changed: false`. | issue, `blockedBy`* |
| `remove_blocked_by` | Removes a blocked-by dependency. Idempotent: a blocker that is not there gives `changed: false`. | issue, `blockedBy`* |

### Milestones (`src/tools/milestones.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `create_milestone` | Creates a milestone in a repository. Returns its number and ID. | `owner`*, `repo`*, `title`*, `description`, `dueOn` (ISO 8601) |
| `set_issue_milestone` | Sets or changes the milestone of an existing issue or pull request. | `owner`*, `repo`*, `issueNumber`*, `milestoneNumber`* (a number, or `null` to clear) |

### Sub-issues (`src/tools/subissues.ts`)

These three tools take node IDs. To read sub-issues use `list_sub_issues`; to create an issue directly as a sub-issue use `parentIssue` on `create_issue`.

| Tool | What it does | Key inputs |
|---|---|---|
| `add_subissue` | Adds a sub-issue to a parent issue. | `issueId`* (parent node ID), `subIssueId` or `subIssueUrl`, `replaceParent` |
| `remove_subissue` | Removes a sub-issue from its parent. | `issueId`*, `subIssueId`* |
| `reprioritize_subissue` | Moves a sub-issue within its parent's list. Give `afterId` or `beforeId`, not both. | `issueId`*, `subIssueId`*, `afterId` or `beforeId` |

### Repositories (`src/tools/repositories.ts`)

| Tool | What it does | Key inputs |
|---|---|---|
| `get_repository_info` | Returns the repository ID, the labels (id, name) and milestones (id, number, title) across all pages, and the available issue types. | `owner`*, `repo`* |

## Notes on specific areas

### Issue types

Issue types (Task, Bug, Feature, or whatever the owner has defined) can be read and set by name:

- **Read**: `list_issue_types` for a repository or an organization, and `issueTypes` in the result of `get_repository_info`. `list_project_items` and `list_sub_issues` report each issue's type.
- **Set at creation**: `issueType` on `create_issue`.
- **Set or clear later**: `set_issue_type`, next to `set_issue_milestone` in the flow for existing issues. Pass `type: null` (or an empty string) to clear it.

Behaviour that is defined:

- The name matches case-insensitively. An unknown name fails with `Issue type "X" not found in owner/repo. Available types: Task, Bug, Feature`. A type that exists but is disabled fails in the same way, naming it as disabled.
- Pull requests have no issue type. `set_issue_type` on a pull request fails with a message that says so.
- **User-owned repositories**: issue types are readable through `Repository.issueTypes` for user-owned and organization-owned repositories alike (observed in December 2026; Task, Bug and Feature by default). This differs from the earlier finding recorded on issue #31, where the field was `null` for user-owned repositories. What is still not possible is listing types for a user account on its own: `list_issue_types` without `repo` works for organizations only, so pass `repo` for a personal repository.
- **A repository with no issue types**: `set_issue_type` and `create_issue` fail with a message that names the cause. For an organization-owned repository it says that no types are enabled and where an organization owner can add them (Settings > Planning > Issue types). For a user-owned repository it says there is nothing to set.
- If the credential cannot read issue types, `get_repository_info` still returns everything else, with `issueTypes: null` and the reason in `issueTypesError`.

### Iterations

GitHub has no mutation for a single iteration: the whole iteration configuration is replaced, and that regenerates every iteration ID and detaches every item's assignment. `add_iteration` and `update_iteration` therefore:

1. Snapshot every item-to-iteration value and write it to disk under `~/.config/github-projects-mcp/iteration-snapshots/`. If the file cannot be written, the call fails before mutating anything.
2. Replace the configuration.
3. Re-apply the assignments by iteration title, one mutation per assigned item. Archived items are included: each is unarchived for the write and archived again.
4. Read the written items back and write again any whose iteration is not there. See [Snapshots](#snapshots).

The result includes `snapshotPath` and `assignmentsRestored: { restored, verified, retried, failed, byIteration }`, so a partial restore is visible. On a large board the restore takes minutes; if the process dies in that window the values are not recoverable from the API, and the snapshot is replayed with `restore_iteration_snapshot`. That tool re-applies assignments against the field's current iteration IDs, read fresh; the IDs in the file are only there for a person reading it.

- **Titles must be unique.** The restore is keyed by title, the only identifier that survives the mutation. A call that would leave two iterations with the same title is refused.
- **Renames are remapped.** When `update_iteration` changes a title, items on that iteration follow it to the new title.
- **`create_iteration_field`** refuses to reconfigure a field of the same name that already holds iterations. If such a field exists but is empty, it is adopted and configured, and the result carries `"adopted": true`.

`dryRun: true` on `add_iteration` or `update_iteration` mutates nothing and writes no snapshot file:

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
  // As they would be. No ids: every one is regenerated by the mutation.
  "iterationsAfter": [
    { "title": "Phase 7: B", "startDate": "2026-08-17", "duration": 14 }
  ],
  // Non-null when a title change is detected.
  "rename": { "from": "Phase 7: A", "to": "Phase 7: B", "assignmentsRemapped": 1 },
  // Keyed by the titles the restore will use, after the remap.
  "assignments": { "total": 24, "byIteration": { "Phase 7: B": 1, "Phase 6": 23 } }
}
```

Comparing `assignments.byIteration` from the dry run with `assignmentsRestored.byIteration` from the real call verifies the result.

### Select field options

`update_project_field` sends the existing option IDs back to GitHub, which is what keeps item values attached when options are renamed, recolored or reordered. It does not rely on that alone: when options change it snapshots the item values to `~/.config/github-projects-mcp/field-snapshots/` first, re-reads them after the mutation, restores any that went missing, and verifies that restore with another read (see [Snapshots](#snapshots)). A rename of the field itself changes no option and writes no snapshot. Removing an option that items hold clears that value from those items and needs `confirmRemoval: true`.

This was checked against the live API in December 2026, on a single-select field, on the built-in Status field and on a multi-select field: adding, renaming, recoloring, re-describing, reordering and removing options kept every option ID and every item value, archived items included, and the restore step had nothing to do (`optionIdsPreserved: true`, `wiped: 0`). The same update sent without option IDs gave every option a new ID and emptied the field on every item, which `restore_field_snapshot` then put back. So the IDs are what preserves the values, and the snapshot is a safety net that has not been needed so far.

When a call both renames an option and reorders, `optionOrder` takes the new name.

## Known API limits

These are limits of GitHub's API, not of this server. The tools report them instead of failing silently.

- **Built-in workflows** can be listed and deleted, not created, edited, enabled or disabled. A deleted workflow can only be rebuilt in the GitHub UI.
- **Built-in workflows act on what the tools do.** A new project has "Auto-close issue" and "Item closed" enabled: setting Status to Done closes the issue, and closing an issue sets its Status to Done. `list_project_workflows` shows what is enabled.
- **Built-in fields cannot be deleted**, Status included: GitHub answers "Only custom fields can be deleted". The last view of a project cannot be deleted either.
- **An archived item's fields cannot be changed** until it is unarchived.
- **Views**: the name, layout, filter and visible fields can be set. Sorting, grouping, the board's column field and slicing cannot; `list_project_views` returns them read-only and they are changed in the GitHub UI.
- **Item position is project-global.** `move_item` changes the item's rank in the project's manual order, which every view shares and which shows only in views without a sort. It does not move an item between board columns; that is the Status (or other grouping) field.
- **Templates are organization-only.** `mark_project_as_template` rejects a user-owned project.
- **A field's data type cannot be changed.** Create a new field and move the values.
- **Items can be ordered by board position only** when listing.
- **Issue types cannot be listed for a user account**, only for an organization or a repository.

## Example

Create an issue on a board with its metadata, then move it along:

```jsonc
// 1. create_issue: labels by name, type, parent and board placement in one call
{
  "owner": "octo-org",
  "repo": "website",
  "title": "Checkout fails for saved cards",
  "body": "Steps to reproduce ...",
  "labels": ["bug", "priority:high"],
  "issueType": "Bug",
  "parentIssue": "120",
  "projects": [{ "number": 7, "status": "Todo" }]
}

// 2. set_item_field_value: several fields by name
{
  "owner": "octo-org",
  "projectNumber": 7,
  "issue": "octo-org/website#134",
  "fields": { "Status": "In Progress", "Sprint": "@current", "Estimate": 3 }
}

// 3. list_project_items: what is in progress this sprint
{
  "owner": "octo-org",
  "projectNumber": 7,
  "query": "status:\"In Progress\" iteration:@current"
}
```

## Development

```bash
git clone https://github.com/joaodotwork/plantas-github-projects-mcp.git
cd plantas-github-projects-mcp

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
#  tests are not published to npm; this checks them anyway)
pnpm run typecheck

# Run the built server over stdio
node dist/index.js
```

Layout: `src/index.ts` is the stdio entry point, `src/server.ts` builds the server, `src/auth/` resolves credentials, and each file in `src/tools/` exports the tools of one area. `src/tools/modules.ts` lists the modules and `src/tools/registry.ts` assembles them, failing at startup on a duplicate tool name.

`src/docs.test.ts` fails when the tool reference above does not list exactly the registered tools, or when the version in `src/server.ts` and `package.json` differ.

CI runs build, typecheck, and tests on every push and pull request across Node 22 and 24,
and fails if `package-lock.json` or `yarn.lock` reappears alongside `pnpm-lock.yaml`.

## License

MIT

## Author

João Doria de Souza ([@joaodotwork](https://github.com/joaodotwork))

---

**Built with the MCP SDK** - Model Context Protocol
