# Vayro management MCP

A local, read-only MCP server for one Vayro project. It lets an assistant without a shell check a config and dry-run a deploy. It cannot publish, roll back, approve or revoke anything. Version 0.1.0.

| Tool | What it does | Network |
|---|---|---|
| `vayro_doctor` | Checks the config, project link and saved access | None |
| `vayro_discover` | Scans source for Next.js, FastAPI and Express routes without running it | None |
| `vayro_preview` | Validates the config and lists tools and missing credentials | None |
| `vayro_status` | Reads the live revision, version and endpoint | Vayro API |
| `vayro_releases` | Lists published versions, which one is live, how each was published and what changed | Vayro API |
| `vayro_activity` | Lists recent releases, checks and tool calls | Vayro API |
| `vayro_dry_run` | Compares the config with the live release | Vayro API, once the project is linked |

`vayro_dry_run` accepts an optional `expectedRevision` (a number or `"latest"`). The other tools take no arguments.

## Set up

It is installed together with the Vayro command line tool, so most people never install it themselves. To build it from this repository:

```sh
cd packages/management-mcp
npm ci
npm run build
```

If it came with your copy of the Vayro CLI, the CLI can add it to the project's Claude Code and Cursor settings. It shows the change and asks first, changes nothing else in the file, and prints the command to run for Codex:

```sh
vayro agent add --mcp
```

Otherwise add it to your MCP client yourself, with absolute paths:

```json
{
  "mcpServers": {
    "vayro-management": {
      "command": "node",
      "args": ["/path/to/packages/management-mcp/dist/server.js", "--project-dir", "/path/to/your/app"]
    }
  }
}
```

In Claude Code, run `/mcp` to check that it is connected. Add `--file name.json` if the config is not called `vayro.json`. For several projects, add one server for each.

Live reads use the access the owner approved through the Vayro CLI on this machine. Until a project has been deployed or linked with the CLI, only the offline tools have anything to show.

## Results

Each result is one `vayro.management/1` object with `ok`, `state`, `projectId`, `revision`, `endpoint`, `warnings`, `error` and `data`. When `forOwner` is set, it holds the next step for a person: `message` says what to do, `ask` is a question only they can answer, and `command` or `url` is what to run or open after that. The server never runs the command, because it may publish or ask for approval.

## Limits

- Each tool maps to one fixed command of the Vayro CLI bundled in `dist`. A `vayro` on your `PATH` is not used.
- The project directory is set when the server starts. No tool argument can change it.
- `VAYRO_TOKEN` is ignored, so do not put a token in the client config. This server is not for CI.
- `VAYRO_API_ORIGIN` is honoured, as in the CLI. Only set it to an origin you trust.
- A linked dry run sends the config to Vayro to be compared. Vayro publishes nothing.
- If Vayro refuses the saved access, for example because it expired or was revoked, the CLI deletes it from `~/.config/vayro` and the result says so. The owner then runs the command in `forOwner`. That and tightening the permissions of that folder are the only local changes a tool can cause.
- The access itself is the CLI's, which may include deploy rights. The restriction to reads is in this server, so it does not limit an assistant that also has a shell.
- `vayro_activity` covers recent events only. It never includes the arguments or results of a tool call.

The server speaks MCP `2025-11-25` and `2025-06-18` over stdio.

## Development

```sh
npm run typecheck
npm test    # builds into a temporary folder and uses a fake local API
```
