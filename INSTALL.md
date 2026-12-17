# Installation Guide

This server runs over stdio and works with any MCP client. This guide covers Claude Code and Claude Desktop in detail; other clients take the same command (`npx -y @joaodotwork/plantas-github-projects-mcp`).

- [Requirements](#requirements)
- [1. Log in with the GitHub CLI](#1-log-in-with-the-github-cli)
- [2. Add the server](#2-add-the-server)
- [3. Verify](#3-verify)
- [Other ways to authenticate](#other-ways-to-authenticate)
- [Upgrading from 1.x](#upgrading-from-1x)
- [Troubleshooting](#troubleshooting)
- [Running from source](#running-from-source)

## Requirements

- Node.js 22 or later (`node --version`)
- The [GitHub CLI](https://cli.github.com) (`gh --version`), unless you use a token in an environment variable

## 1. Log in with the GitHub CLI

```bash
gh auth login -s project,read:org
```

If you are already logged in, add the scope to the existing login instead:

```bash
gh auth refresh -s project,read:org
```

Check the result with `gh auth status`: the "Token scopes" line must include `project`.

The server asks `gh` for its token (`gh auth token`) when a tool is called. It keeps the token in memory only and asks again if GitHub answers 401. There is no token to copy into a configuration file and nothing to update when the token changes.

## 2. Add the server

Add it with no `env` block. Environment variables are only needed for the [other ways to authenticate](#other-ways-to-authenticate).

### Claude Code

```bash
claude mcp add github-projects -- npx -y @joaodotwork/plantas-github-projects-mcp
```

Everything after `--` is the command that starts the server. Options for `claude mcp add` itself go before the `--`, for example `--scope user` to make the server available in all your projects:

```bash
claude mcp add --scope user github-projects -- npx -y @joaodotwork/plantas-github-projects-mcp
```

```bash
claude mcp list                    # check that it is registered
claude mcp remove github-projects  # remove it
```

Start a new Claude Code session afterwards; a running session does not pick up a server added after it started.

### Claude Desktop

Edit the configuration file:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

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

Quit Claude Desktop completely and open it again.

Claude Desktop is started from the Dock or a launcher, so the server may get a `PATH` without your shell's additions. The server looks for `gh` on `PATH`, then at `/opt/homebrew/bin/gh` and `/usr/local/bin/gh`. If `gh` is installed elsewhere, use a token in an environment variable (below).

### Other clients

Use the same definition: command `npx`, arguments `-y @joaodotwork/plantas-github-projects-mcp`, no environment.

### Global install instead of npx

```bash
npm install -g @joaodotwork/plantas-github-projects-mcp
```

Then use `github-projects-mcp` as the command, with no arguments.

## 3. Verify

Ask the client to call the `auth_status` tool. A working setup returns:

```json
{
  "authenticated": true,
  "source": "gh",
  "login": "your-login",
  "scopes": ["gist", "project", "read:org", "repo"],
  "host": "github.com",
  "warnings": []
}
```

The server lists 68 tools in version 2.0.0. The [README](README.md#tool-reference) has the full reference.

## Other ways to authenticate

The server tries these sources in order on each tool call and uses the first one GitHub accepts with the `project` scope:

1. `GITHUB_PROJECTS_MCP_TOKEN`
2. `GITHUB_TOKEN`
3. `GH_TOKEN`
4. `gh auth token`
5. The OAuth device flow, only when `GITHUB_CLIENT_ID` is set

### Token in an environment variable

Create a classic personal access token at https://github.com/settings/tokens/new with the `project` scope. Add `repo` for the tools that create or edit issues, labels and milestones, and `read:org` for organization projects.

Claude Code:

```bash
claude mcp add github-projects \
  --env GITHUB_PROJECTS_MCP_TOKEN=ghp_your_token_here \
  -- npx -y @joaodotwork/plantas-github-projects-mcp
```

Claude Desktop:

```json
{
  "mcpServers": {
    "github-projects": {
      "command": "npx",
      "args": ["-y", "@joaodotwork/plantas-github-projects-mcp"],
      "env": {
        "GITHUB_PROJECTS_MCP_TOKEN": "ghp_your_token_here"
      }
    }
  }
}
```

`GITHUB_TOKEN` and `GH_TOKEN` work the same way. A token that GitHub rejects does not stop the server: it goes on to the next source, so an expired token in the configuration falls back to `gh` when `gh` is logged in.

### OAuth device flow (opt-in)

1. Register an OAuth App at https://github.com/settings/developers and switch on "Enable Device Flow".
2. Give the server the app's client ID as `GITHUB_CLIENT_ID`. No client secret is used.

```bash
claude mcp add github-projects \
  --env GITHUB_CLIENT_ID=your_client_id \
  -- npx -y @joaodotwork/plantas-github-projects-mcp
```

3. The device flow is reached only when no environment token and no `gh` login works. The first tool call then returns a URL, a code and the time the code expires. Authorize in the browser and call the tool again.

The token is stored as plain JSON in `~/.config/github-projects-mcp/credentials.json` (file mode `0600`). The device flow works for github.com only.

### GitHub Enterprise Server

Add `GH_HOST=github.example.com` to the server's environment and log in to that host with `gh auth login -h github.example.com -s project,read:org`.

## Upgrading from 1.x

Version 2.0.0 changes how the server authenticates. To move an existing setup over:

1. **Log in with `gh`**: `gh auth login -s project,read:org`, or `gh auth refresh -s project,read:org` if you already use `gh`.
2. **Remove `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` from the MCP configuration**, unless you want to keep the device flow. `GITHUB_CLIENT_SECRET` is no longer read at all. If `GITHUB_CLIENT_ID` stays, the device flow remains available, but only as the last source after environment tokens and `gh`.
3. **Remove stray arguments after the package name.** Arguments such as `--scope user` after `@joaodotwork/plantas-github-projects-mcp` are passed to the server, which takes none. `--scope` is a flag of `claude mcp add` and belongs before the `--`. The `args` list should be exactly `["-y", "@joaodotwork/plantas-github-projects-mcp"]`.
4. **Optionally delete the old credential file** by hand: `~/.config/github-projects-mcp/credentials.enc`. Version 2 never reads, migrates or deletes it, and the same goes for a 1.x `config.json` in that directory. Leave the `iteration-snapshots/` directory in place.
5. **Reload the client** so it starts the new version, then call `auth_status`.

With Claude Code, the simplest way to do steps 2 and 3 is to remove the entry and add it again:

```bash
claude mcp remove github-projects
claude mcp add github-projects -- npx -y @joaodotwork/plantas-github-projects-mcp
```

If the entry was added with a scope, pass the same `--scope` to both commands, before the server name.

Existing tools keep their names and inputs. See [CHANGELOG.md](CHANGELOG.md) for the full list of changes.

## Troubleshooting

### Authentication errors

Call `auth_status`. When no credential works, it (and every other tool) returns one message that lists each source tried, why it failed, and the command that fixes it, for example:

```text
GitHub authentication failed for github.com. Sources tried, in order:
1. GITHUB_PROJECTS_MCP_TOKEN: not set
2. GITHUB_TOKEN: not set
3. GH_TOKEN: not set
4. gh CLI (`gh auth token`): token is valid (login your-login) but lacks the `project` scope (scopes: gist, read:org, repo)
5. Device flow (GITHUB_CLIENT_ID): disabled (GITHUB_CLIENT_ID not set)

Fix: run `gh auth refresh -s project,read:org` in a terminal, then call the tool again.
Nothing is cached: credentials are re-read on the next call.
```

Run the fix and call the tool again. The server and the client do not need to be restarted: failures are not cached and the credential is re-read on the next call. The [README](README.md#troubleshooting) explains each reason.

### The tools do not appear

The server did not start, or the client has not reloaded its configuration.

- Check that `node --version` is 22 or later and that `npx` is on the `PATH` the client uses.
- Check that the configuration is valid JSON and that `args` holds only `-y` and the package name.
- Claude Desktop logs: `tail -f ~/Library/Logs/Claude/mcp*.log`
- Claude Code: `claude mcp list` shows whether the server connected.
- Run the server by hand: `npx -y @joaodotwork/plantas-github-projects-mcp` should print `GitHub Projects MCP Server v2.0.0 starting...` and wait for input. Stop it with Ctrl+C.

### `gh` works in the terminal but the server reports "GitHub CLI not installed"

The client started the server with a `PATH` that does not contain `gh`, and `gh` is not at `/opt/homebrew/bin/gh` or `/usr/local/bin/gh`. Either add a `PATH` entry to the server's `env` in the client configuration, or use a token in an environment variable.

## Running from source

```bash
git clone https://github.com/joaodotwork/plantas-github-projects-mcp.git
cd plantas-github-projects-mcp
pnpm install
pnpm run build

claude mcp add github-projects-dev -- node "$(pwd)/dist/index.js"
```
