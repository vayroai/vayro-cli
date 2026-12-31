# vayro

Turn an API you own into a hosted MCP server from the terminal. The owner approves each new kind of access in a browser.

```sh
npx vayro-cli                       # asks one question at a time, from your API to a live server
```

This changes nothing in your project, so it works the same for an API in Python, Go or any other language. To keep it in a Node project, run `npm install --save-dev vayro-cli`, which adds the `vayro` command. The examples below write `vayro` for `npx vayro-cli`. It needs Node 20 or later and a [Vayro](https://vayro.ai) account for anything that deploys.

It finds your OpenAPI file or routes, asks for the public address and who should see the data, lets you pick the tools, shows a preview and asks for approval in the browser. Everything you answer is saved in `vayro.json`, so you can stop at any point and run it again to carry on. Without a terminal, `vayro setup` asks nothing and prints where the project is and the one next step.

Or run each step yourself:

```sh
vayro init --openapi openapi.yaml   # writes vayro.json with every tool off
vayro setup --tools list_bookings   # turns on this tool, and turns off the rest
vayro preview                       # offline: tools, access and values you still need
vayro deploy                        # prints an approval link the first time
vayro deploy --resume               # collects the result
vayro test --tool list_bookings     # checks the live endpoint and one read
vayro releases                      # published versions, the live one, who and what changed
vayro activity                      # recent releases, checks and tool calls
```

Run `vayro --help` for every command and option.

You do not need an OpenAPI file. `vayro setup` finds routes in Next.js App Router, Express and FastAPI code. For anything else, write `vayro.json` for one read, following [the format](https://vayro.ai/docs/cli), and check it with `vayro preview`. `vayro setup --json` gives a coding assistant a config to fill in. `vayro init` with no options only checks a config that is already there. `vayro init --sample` writes a sample that points at a placeholder address.

## For agents and CI

When output is not a terminal, or with `--json`, each command prints one `vayro.cli/1` JSON object to stdout and progress to stderr. The same happens when an assistant such as Claude Code or Cursor runs the command, and nothing is ever asked. `deploy` returns immediately with `approval_pending` and exit code 3. That is expected. Give the owner `next.url` and the code in `data.userCode`, and stop. Run `next.resume` in the same folder after they approve.

`next` is the one thing to do now, and is `null` only when nothing follows:

| Field | Holds |
|---|---|
| `action` | `run_command`, `ask_person`, `edit_config`, `open_url`, `human_review`, `review`, `connect_client` or `replace_token` |
| `message` | What to do and why |
| `ask` | A question only a person can answer. Do not answer it for them |
| `resume` | The command to run after that. Replace anything in `<angle brackets>` |
| `url`, `expiresAt` | A page to open, and when it stops working |

After a deploy, `next` is `vayro test`, which only checks that the endpoint lists its tools. A read is a real call to your API, so it is always a question for a person first.

On a first install, every import and draft leaves all tools off, nothing suggests `deploy` until a person has chosen a tool, and `deploy` refuses with `no_tools_enabled` and exit code 2. A live project may turn every tool off, because that is how an owner shuts it down.

`setup --tools` turns off every tool it does not name. If someone had turned one of those on, it names the tool and asks first. Without a terminal it stops with `confirmation_required` and exit code 3, and changes nothing.

In a folder that already has a live project, `setup` asks what the person wants before anything else. Commands that would write a new `vayro.json` there stop with `already_deployed`. While an approval is unfinished, they stop with `approval_unfinished`, and so does `setup --tools`.

If a link expired, or the folder that asked is gone, look for the project in the dashboard before you deploy again. Its Your API page shows the project ID and revision and can download `vayro.json`. `vayro deploy --project <id> --expected-revision <n>` then links the folder to it after one more approval, instead of making a second server.

| Exit code | Meaning |
|---|---|
| 0 | Success |
| 1 | Failed |
| 2 | Invalid config or usage |
| 3 | Approval pending or required |
| 4 | Denied or expired |
| 5 | Revision conflict |
| 6 | Access grant missing or revoked |

CI can set `VAYRO_TOKEN`. If the committed revision is behind the live one, `deploy` stops with exit code 5. Pass `--expected-revision latest` to replace whatever is live.

## Add the skill to an AI assistant

```sh
vayro agent add                    # the assistants used in this project
vayro agent add --client cursor    # or claude, codex, all
vayro agent status
vayro agent remove
```

| Assistant | Folder | `--mcp` also changes |
|---|---|---|
| Claude Code | `.claude/skills/vayro/` | `.mcp.json` |
| Cursor | `.cursor/skills/vayro/` | `.cursor/mcp.json` |
| Codex | `.agents/skills/vayro/` | Nothing. It prints the `codex mcp add` command to run |

The skill ships inside this package, so this works offline. It writes to the repository you run it in, or to the current folder when there is no repository, and `--file` does not change that. It refuses your home folder and the top of the file system with `not_a_project`. It lists every file first and asks before it writes. Without a terminal it stops with `confirmation_required` and exit code 3 until you add `--yes`.

`.vayro/agent.json` records what was written. `remove` deletes only that, and keeps any file that was edited since. A skill file Vayro did not write is replaced only if a person sees the difference and agrees to that file, never by `--yes`. Links are not followed, so nothing is written outside the project.

`--mcp` also adds Vayro's read-only management server to the project's MCP config. It is off by default. The server is installed together with this package, so there is nothing else to install. When it is missing, the command answers `management_mcp_missing` and changes nothing. See [Command line and config](https://vayro.ai/docs/cli).

An MCP config that is already there gets Vayro's one entry, and every other character stays as it was. This holds with `--yes` too. If the file has something that could get lost, such as a comment, a trailing comma, a repeated key or a very long number, the command stops with `mcp_config_unreadable`, changes nothing and prints the entry for you to add by hand.

For the MCP config, `vayro agent status` says `installed` only when the entry is still the one Vayro recorded writing. Otherwise it says `not_added_by_vayro`, `changed_since_added`, `missing` or `unreadable`.

## After a deploy

`data.connect` holds what the owner's customers need: the `endpoint`, the `clientsPage` with steps for each AI client, who can sign in now, a `question` to ask, and how to verify the answer with a real sign-in. When customers sign in to your API or use their own keys, `test --tool` cannot make a read. It reports `needs_signed_in_client`, which is not a pass.

## Releases and activity

Both commands only read, and use the access the owner has already approved. With `--json`:

- `releases` returns `data.releases`, newest first. Each has `version`, `revision`, `live`, `published` and `restored`. The last two hold `at`, `actor` and `diff`, or are `null`. `actor` is `cli` for an access grant and `browser` for an owner who was signed in. Vayro does not say which person or grant. `restored` is set when a rollback brought that version back.
- `activity` returns `data.events`, newest first. Tool calls show the tool, status, duration and client, never arguments or results.

Vayro returns the 100 newest releases and the 50 newest events. Busy projects can lose the publishing details of older releases, so those are `null` with a warning.

## When access ends

A grant lasts 30 days, and the owner can revoke it sooner. When Vayro refuses a grant, the CLI deletes the saved copy, even during a read such as `status`, and says so with exit code 6. Vayro refuses one that expired, was revoked, or was approved by someone who is no longer an owner, so no dead token stays on disk. The endpoint, your config and the project link are not affected.

`vayro deploy` asks for new access. The owner's approval also publishes the local config, so run `vayro preview` first.

The saved copy is kept when the clock on this machine says it has expired, because the clock may be wrong, and when a 401 did not come from Vayro, such as one from a proxy.

## Passthrough sign-in

A project whose users sign in to your own OAuth issuer is set up in the dashboard first. Then run `vayro deploy --project <id> --expected-revision <n>`. After approval the directory is linked and later deploys need neither option.

## Import from docs

`import-docs` finds operations in local Markdown or text files. It runs offline, never calls a model and never follows links.

```sh
vayro import-docs guide.md                       # preview; writes nothing
vayro import-docs guide.md --base-url https://api.example.com
vayro import-docs guide.md --create              # review in a terminal, then create vayro.json
```

The preview lists tools, the line numbers behind each value, skipped operations, warnings and the fields a person has to confirm. It does not print descriptions or quote the docs. Known credential formats are removed from imported text, but remove real credentials and customer data from the docs first.

`--create` asks the person at the terminal to confirm the API address, the credential and every flagged field, and to choose operations by number. It creates a new file with every tool off and never replaces one. No option answers these questions. Without a terminal, or with `--json`, it stops with `human_review_required` and exit code 3. The owner can then run `next.resume` in their own terminal, or open `next.url`, choose **Import or enter API details**, then **Docs**, and paste the docs there. The CLI cannot tell who is typing, so an agent must not answer the questions through a terminal it controls.

If the docs are loosely written, a local agent can read them and pass what it found:

```sh
vayro import-docs guide.md --extraction found.json
```

```json
{
  "version": 1,
  "baseUrl": { "value": "https://api.example.com", "evidence": [{ "source": "guide.md", "quote": "lives at https://api.example.com" }] },
  "auth": { "value": { "mode": "static", "header": "X-Api-Key", "secretRef": "ROOMS_KEY" }, "evidence": [{ "source": "guide.md", "quote": "in the X-Api-Key header" }] },
  "operations": [{
    "method": "GET", "path": "/rooms", "title": "Find rooms",
    "evidence": [{ "source": "guide.md", "quote": "issue a GET to /rooms" }],
    "parameters": [{ "name": "floor", "in": "query", "required": false, "schema": { "type": "integer" }, "evidence": [{ "source": "guide.md", "quote": "optional floor value" }] }]
  }]
}
```

`source` is the file's path relative to the current directory, as listed in `data.documents`. For a file outside it, use the file name. Quotations are checked against the docs, and a value without a matching quotation is flagged. The extraction cannot turn a tool on.

Input files must be `.md`, `.markdown`, `.mdx` or `.txt`. A path that is or passes through a symbolic link is refused.

## Import GraphQL queries

`import-graphql` turns chosen queries of a GraphQL API into read tools. It works from a schema file on disk, either SDL (`.graphql`, `.graphqls`, `.gql`) or a saved introspection result (`.json`). It runs offline and never contacts the API.

```sh
vayro import-graphql schema.graphql --endpoint https://api.example.com/graphql --auth bearer
vayro import-graphql schema.graphql --endpoint https://api.example.com/graphql --auth bearer --queries queries.graphql
```

With a schema alone, it drafts one simple query for each field the schema offers. For tools people will use, write named queries in a file and pass it with `--queries`. A `#` comment directly above a query becomes the tool's description:

```graphql
# Bookings of the signed-in customer, newest first, with service and status.
query MyBookings($count: Int! = 20) {
  me { bookings(first: $count) { id service startsAt status } }
}
```

Mutations and subscriptions are always left out. If a variable uses a custom scalar, add `--scalar DateTime=string`.

Add `--create` to review the queries and write the config. The rules are the same as for `import-docs`: a person at the terminal confirms the address and credential, reads each query and its inputs in full, and accepts every point listed for it. Every tool starts off. Without a terminal it stops with `human_review_required` and exit code 3.

A tool keeps its reviewed query, and assistants can only set its variables. Turning a tool on or off is an ordinary edit. If the query, its inputs, the tool's text or the address changes, the config is no longer valid until the query is imported and reviewed again. To use REST and GraphQL tools together, import into another file with `--file` and copy the `tools` entries. Both files must use the same `baseUrl`.

GraphQL tools are not available on every Vayro server yet. Where they are off, `deploy` answers `graphql_unavailable` and publishes nothing.

## What is stored where

- `vayro.json` is the source of truth. It names credentials with `secretRef` and never holds their values. The owner types those into the approval page. In `userKey` mode there is no shared credential, and nobody is asked for one here.
- `.vayro/project.json` links the directory to its project. It has no secrets and can be committed.
- `~/.config/vayro` holds access grants and pending approvals, readable only by you. It also notes which tools you chose. `vayro logout` revokes and removes the grant for the current project.

Requests go to `https://app.vayro.ai`. Only the `VAYRO_API_ORIGIN` environment variable can change that. An origin named in a project file is compared with it, never used.

## Development

```sh
npm ci
npm run typecheck
npm test        # fake local server, plus a packed install
```

The package imports `../core/src` and bundles it. Its one runtime dependency is `vayro-management-mcp`, the read-only server that `agent add --mcp` sets up.

## Discover routes offline

Run this from the app directory. The scanner reads source files without running them. It recognises Next.js App Router, FastAPI and Express. A scan may miss dynamic or conditional routes. Review the file and line evidence, warnings and authentication hints.

```sh
vayro discover --json
vayro discover --draft --name Bookings --base-url https://api.example.com --auth none
vayro preview
```

Replace the example address with your API. For multiple apps, add `--app` with the ID in the scan. Choose `--auth none` for a public API. The bearer option creates an API_TOKEN reference for one shared credential, so everyone who connects sees the same account. Use a separate per-user flow for customer data. Never put a token in the command.

A draft requires a complete scan and an unused output path. It omits blocked routes and routes with unresolved inputs. Every tool starts disabled. Check methods, effects, inputs and descriptions before enabling tools in the file. Run preview again before deployment.
