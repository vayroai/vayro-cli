# Vayro CLI

Turn an API you own into a hosted MCP server, from the terminal or from your coding assistant. [Vayro](https://vayro.ai) hosts the server, runs sign-in for AI clients and keeps request logs. You choose which operations become tools, and you approve every release in your browser.

```sh
npx vayro-cli
```

It finds your OpenAPI file or your routes, asks for the API's public address and who should see the data, lets you pick the tools, shows a preview and waits for your approval. Tools that change data start off.

Prefer to let an assistant do it? Paste this into Claude Code, Cursor or Codex:

> Read https://vayro.ai/docs/assistants and set up Vayro for this API with the npm package vayro-cli. Start with one read-only tool. Stop when I need to approve something.

Or install the skill into your project, so the assistant knows the steps without being told:

```sh
npx vayro-cli agent add
```

## What is in this repository

| Path | What it is |
|---|---|
| [packages/cli](packages/cli) | The `vayro` command line tool, published to npm as [`vayro-cli`](https://www.npmjs.com/package/vayro-cli) |
| [packages/core](packages/core) | The `vayro.json` format: types, validation, importers for OpenAPI, cURL, Postman and docs, and the compiler the CLI bundles |
| [packages/management-mcp](packages/management-mcp) | A local, read-only MCP server an assistant can use to check a config and dry-run a deploy |
| [skills/vayro](skills/vayro) | The skill that `vayro agent add` installs for Claude Code, Cursor and Codex |
| [actions/vayro-diff](actions/vayro-diff) | A GitHub Action that shows what a pull request changes in `vayro.json`. Offline, with no secrets or token |
| [examples](examples) | Two small APIs with synthetic data, and ready-made configs for them |

The hosted service itself, the dashboard and the MCP runtime, is not in this repository.

## What the CLI does and does not do

- It reads your source and your OpenAPI file on your machine. Discovery and preview are offline.
- It never deploys by itself. The first deploy, and any later change that widens access, prints a link, and a workspace owner approves it in a browser.
- It stores access grants in `~/.config/vayro`, readable only by you. `vayro logout` revokes and removes them.
- `vayro agent add` lists every file before it writes, writes only inside the project, and `vayro agent remove` takes out only what it added.

Full reference: [vayro.ai/docs/cli](https://vayro.ai/docs/cli). The config format: [packages/core/schema.json](packages/core/schema.json).

## Development

Node 20 or later.

```sh
cd packages/management-mcp && npm ci && npm run build && npm test
cd ../cli && npm ci && npm test
```

The CLI's tests run against a fake local server and a packed install. Nothing contacts Vayro.

This repository is published from Vayro's main repository, where the hosted service lives, so the history here is a series of releases. Issues and pull requests are welcome; a merged change is applied upstream and appears in the next release.

## Security

Please report a vulnerability privately. See [SECURITY.md](SECURITY.md).

## Licence

MIT. See [LICENSE](LICENSE).
