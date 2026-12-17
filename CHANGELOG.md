# Changelog

Versions before 2.0.0 are described in the [GitHub releases](https://github.com/joaodotwork/plantas-github-projects-mcp/releases) and the commit history.

## 2.0.1

- Added `server.json` and the `mcpName` field in `package.json`, so the server can be listed in the official MCP Registry as `io.github.joaodotwork/plantas-github-projects-mcp`. No code changes.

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

Found by running the tools against a live throwaway project, and fixed:

- `add_iteration` and `update_iteration` lost the iteration of archived items for good: the snapshot left archived items out, and GitHub refuses a field update on an archived item. Archived items are now snapshotted, and restored by unarchiving them for one write.
- `restore_field_snapshot`, and the restore step of `update_project_field`, failed on archived items for the same reason. Fixed in the same way; a failed entry now carries a `reason`.
- `archive_item` on an already archived item crashed on GitHub's empty answer. It now returns `changed: false`.
- `create_project` accepted a `description` and dropped it. It is now stored as the short description.
- `list_projects` with a text `query` and `includeClosed: true` returned open projects only.
- `remove_labels` suggested `createMissing`, which it does not have.
- **A restore is now verified.** `add_iteration` once reported every assignment restored while one item's iteration was missing afterwards. After a restore, the written items are read back and compared with the snapshot; a value that is not there is written again, at most twice, one second apart. This covers `add_iteration`, `update_iteration`, `restore_iteration_snapshot`, `restore_field_snapshot` and the restore step of `update_project_field`. The report gains `verified` and `retried`; a value still missing is listed under `failed` with a `reason` that names the snapshot to replay, and a verifying read that fails is reported as `unverified` instead of being counted as verified. Failed iteration entries now carry a `reason` as well. A restore that verifies first time costs one extra read and no pause. See [Snapshots](README.md#snapshots).
- `add_labels`, `remove_labels`, `add_assignees` and `remove_assignees` echoed the request under `added` / `removed`. They now report what changed: `added` and `alreadyPresent`, or `removed` and `notPresent`.
- `add_blocked_by` on an existing blocker failed with GitHub's "Target issue has already been taken". `add_blocked_by` and `remove_blocked_by` are now idempotent and return `changed: false` when there is nothing to do.
- `delete_project_field` gave no warning for a built-in field. The preview now says that a built-in field cannot be deleted, and a confirmed call is refused with a clear message. The API has no flag for built-in fields: every one but Status is recognised by its data type; Status is an ordinary single-select, so the preview warns by its name and GitHub's refusal is translated.
- `create_iteration_field` left iterations that are already in the past out of its result. They are now returned under `completedIterations`.
- `update_project_collaborators` says so when a collaborator set to role `NONE` is still listed. GitHub keeps listing the user who created the project, and does not return roles.
- The device-flow credential directory kept its mode when it already existed (`0755` on the test machine). It is now set to `0700` when the token is saved.

### Verification status

In December 2026 the tools were run end to end against the live GitHub API: on a throwaway user-owned project, a throwaway organization-owned project, scratch issues, a scratch milestone and one open pull request, all deleted or put back afterwards. Each write was checked with an independent read.

- **Run live:** every read tool (with draft, archived, number, date, multi-select and iteration values), and every write tool except the ones listed below. That includes `create_project_field` for all five types (multi-select fields are accepted on a user account), every value type through `set_item_field_value`, `copy_project`, `delete_project`, the view, workflow and status update tools, and `set_issue_type` on a user-owned repository.
- **Select options:** adding, renaming, recoloring, reordering and removing options through `update_project_field` kept option IDs and item values in every case. See [Select field options](README.md#select-field-options).
- **Milestones and pull requests:** `create_milestone`, and `set_issue_milestone` to set and to clear, on an issue and on a pull request. `add_labels` (with `createMissing`), `remove_labels`, `set_labels`, `add_assignees` and `remove_assignees` on a pull request. `set_issue_type` and `add_blocked_by` refuse a pull request with a clear message.
- **Organization-owned project:** `create_project` (its description is stored as the short description), `list_projects`, `list_project_fields`, `create_draft_issue`, `set_item_field_value`, `create_iteration_field`, `mark_project_as_template` and `unmark_project_as_template` (each is a no-op with `changed: false` the second time), `copy_project` from a project marked as a template, `update_project_collaborators` and `delete_project`. `copy_project` with `includeDraftIssues` copied the custom fields, the iterations (completed ones included), the workflows and the draft issues with their field values. It did not copy the short description, and the copy is not a template.
- **`update_project_collaborators`:** every role (`READER`, `WRITER`, `ADMIN`, `NONE`) was accepted for the user who created the project, and that user stayed listed after each call, `NONE` included. The API returns who collaborates but not with which role, and offers no other read of it, so the effect of a role change could not be confirmed. Not run with a second user or with a team.
- **Restore verification:** `add_iteration` was run 13 more times, and `update_iteration` (a rename), `restore_iteration_snapshot`, `update_project_field` and `restore_field_snapshot` once each, on a project with three assigned items, one of them on a completed iteration and, for the last runs, one archived. Every restore verified at the first check (`retried: 0`) and every independent read agreed.
- **Device-flow login:** the code is returned at once, repeated calls do not block, the login completes after approval in the browser, the credential file is written with mode `0600`, and a new session reuses it without a prompt.
- **Not run live:** `link_project_to_team` and `unlink_project_from_team` beyond their error for a team that does not exist (the test organization has no teams), `link_project_to_repository` on an organization project (it has no repositories), and clearing a Milestone that is set through `clear_item_field_value` (it needs an issue on a project). For the device flow: a code that expires and is replaced by a new one, and the re-read of the `gh` token after a 401. The retry branch of the restore verification never ran live, because no value was ever missing; the automatic restore inside `update_project_field` never ran either, because no value was lost (`restore_field_snapshot` was run against values wiped on purpose). These remain covered by unit tests and by introspection of the live schema.
- **Seen once, not explained:** in one of nine `add_iteration` runs, before the restore was verified, one restored value was missing afterwards although the call reported it restored. Replaying the snapshot with `restore_iteration_snapshot` put it back. It did not happen again in 13 further runs, and its cause was not found. The restore verification is a safety net for it: it catches a value that is missing when the restore ends, not one that disappears later. Compare the result with a fresh `list_project_items` on a board that matters.

Use `dryRun` and the unconfirmed form of the delete tools before the first real call on a board that matters.
