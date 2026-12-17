# Changelog

Versions before 2.0.0 are described in the [GitHub releases](https://github.com/joaodotwork/plantas-github-projects-mcp/releases) and the commit history.

## 2.0.0

Authentication was reworked around the GitHub CLI, and the toolset grew from 19 tools to 68. Existing tools keep their names and inputs. [INSTALL.md](INSTALL.md#upgrading-from-1x) has the upgrade steps.

### Breaking

- **`GITHUB_CLIENT_SECRET` is no longer read.** Remove it from the MCP configuration.
- **The encrypted credential store is gone.** `~/.config/github-projects-mcp/credentials.enc` and the legacy `config.json` are ignored: never read, migrated or deleted. A login stored by 1.x is not carried over.
- **The OAuth device flow is opt-in and last in line.** It runs only when `GITHUB_CLIENT_ID` is set and no environment token or `gh` login works, and only for github.com. Its token is now stored as plain JSON (mode `0600`) in `~/.config/github-projects-mcp/credentials.json`.
- **A credential must have the `project` scope** (tokens that report no scopes, such as fine-grained tokens, are accepted unchecked). A token without it is skipped and the next source is tried.

### Added

- **Authentication through the GitHub CLI.** Credentials are resolved on each tool call in this order: `GITHUB_PROJECTS_MCP_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, then `gh auth token`, then the device flow. `gh` is found on `PATH`, `/opt/homebrew/bin` or `/usr/local/bin`; `GH_HOST` is honoured; the token is kept in memory only and re-read once after a 401.
- **No restart after fixing a login.** Only a validated credential is cached. Failures are never cached, so `gh auth login -s project,read:org` takes effect on the next tool call.
- **One error message for authentication failures**, listing each source tried, why it failed and the command that fixes it. Network errors are reported as network errors, not as bad credentials.
- **`auth_status`** tool: credential source, login, scopes, host and warnings, never the token.
- **Reading** (`src/tools/read.ts`): `list_projects`, `list_project_items`, `get_project_item`, `list_project_fields`, `list_project_views`, `list_sub_issues`, `list_issue_types`.
- **Items** (`src/tools/items.ts`): `add_item_to_project`, `set_item_field_value`, `clear_item_field_value`, `archive_item`, `unarchive_item`, `delete_item`, `move_item`, `create_draft_issue`, `update_draft_issue`, `convert_draft_to_issue`.
- **Fields** (`src/tools/fields.ts`): `create_project_field`, `update_project_field`, `delete_project_field`, `restore_field_snapshot`.
- **Project administration** (`src/tools/project-admin.ts`): `close_project`, `reopen_project`, `delete_project`, `copy_project`, `mark_project_as_template`, `unmark_project_as_template`, `link_project_to_repository`, `unlink_project_from_repository`, `link_project_to_team`, `unlink_project_from_team`, `create_project_view`, `update_project_view`, `delete_project_view`, `update_project_status_update`, `delete_project_status_update`, `update_project_collaborators`, `list_project_workflows`, `delete_project_workflow`.
- **Issue metadata** (`src/tools/issue-meta.ts`): `set_issue_type`, `add_labels`, `remove_labels`, `set_labels`, `add_assignees`, `remove_assignees`, `update_issue`, `add_blocked_by`, `remove_blocked_by`.
- **`create_issue`** accepts `labels` (by name), `issueType`, `parentIssue` and `projects` (boards to add the issue to, with an optional status).
- **`get_repository_info`** returns the available issue types, and all pages of labels and milestones.
- **Safety conventions for the new tools**: `confirm: true` on every tool that deletes (`delete_project` also needs `confirmTitle`), `dryRun` on the item tools and `update_project_field`, and a disk snapshot of item values before `update_project_field` changes select options, under `~/.config/github-projects-mcp/field-snapshots/`.
- `CHANGELOG.md`, and a test that keeps the README tool reference and the version constant in step with the code.

### Changed

- Tools are registered per area in `src/tools/` through a registry that fails at startup on a duplicate name. `src/index.ts` is only the stdio entry point; `src/server.ts` builds the server.
- A missing owner, project, repository, issue or item is reported with a message that names it, in the tools that use the shared resolvers.
- The 401 retry no longer reports unrelated query errors as authentication failures.
- The startup banner reports the package version.

### Fixed

Three device-flow bugs that together made a working login fail after a while:

- The stored credential was encrypted with a key derived from the machine's hostname, which changes with the network on macOS, so the file became undecryptable.
- A pending device flow blocked the next tool call for up to 15 minutes. Polling now runs in the background and an expired code is replaced on the next call.
- A rejected authentication attempt was cached for the life of the process, so the server had to be restarted after logging in again.

Also fixed: tool calls sent with no `arguments` are accepted.

### Verification status

At the time of writing, the read tools and every dry-run and lookup path were run against the live GitHub API. The write tools added in 2.0.0 are covered by unit tests and by introspection of the live GraphQL schema; their mutations had not been run against live data. Use `dryRun` and the unconfirmed form of the delete tools before the first real call on a board that matters.
