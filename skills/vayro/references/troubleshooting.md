# Problems, rollback and reset

Start with these two commands, and do what `next` says. `doctor` checks local setup offline. `status` asks Vayro for the live revision once a project is linked. Neither changes the deployment.

```sh
npx vayro-cli doctor --json
npx vayro-cli status --json
```

Read `state`, `error` and `next` from the JSON on stdout. Progress goes to stderr.

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Succeeded | Report the result. |
| 1 | Failed | Read `error.message` and `checks`. After a network error, repeat the same command once. If it fails again, tell the user and stop. |
| 2 | Invalid config or command | Fix the field named in the error, then preview. |
| 3 | Waiting for a person | Do what `next.message` says. For a deploy, send `next.url`, plus `data.userCode` if there is one, and stop. Only `approval_pending` can be resumed. |
| 4 | Denied or expired | If denied, ask what to change. If expired, ask whether they had approved it before you deploy again. |
| 5 | Someone else changed the project | See below. |
| 6 | CLI access is missing, expired or revoked | See below. Ask first. |

## Codes on the way to a first deploy

| `error.code` or `state` | Meaning |
|---|---|
| `no_source` | `init` with no options found no file to check. It never writes a sample by itself. Run `setup`. |
| `not_a_project` | You are in the home folder or at the top of the file system. Change to the API's folder. |
| `no_tools_enabled` | No tool is on, so nothing was sent. Ask the user to choose one read, then run `setup --tools`. `doctor` reports this too, with exit code 1. |
| `tools_not_chosen` | Several tools are on and nobody has chosen them here. Ask which one read to start with. |
| `needs_description` | A tool that is on has a placeholder description. Write a real one. |
| `needs_address` | `baseUrl` is a sample address. Ask for the real one. |
| `confirmation_required` | From `setup --tools`: this would turn off a tool someone had turned on. Nothing was changed. Ask whether it should stay on. `next.resume` keeps it on. |
| `unknown_tool` | `--tools` named a tool the config does not have. Use a `name` from `data.tools` in the preview. |
| `already_deployed` | This folder has a live project. Tell the user. To change its tools, edit `enabled` in the file. If the file is missing, restore it from version control or have the owner download it from the project's **Your API** page. |
| `approval_unfinished` | An approval request from this folder is still open, so nothing was changed. Finish it with `deploy --resume`. To drop it, `logout` forgets it here, and the owner should not approve it. |
| `approval_overdue` | The link's time is up. Run `deploy --resume` to see whether it was approved. |
| `user_keys_unavailable`, `graphql_unavailable` | This account or server does not have the feature. Tell the user and stop. |
| `passthrough_setup_required` | The owner sets up the sign-in in the dashboard first. |

`not_found` on a first deploy can mean that this Vayro environment does not have the CLI turned on. Ask the user. Do not change `VAYRO_API_ORIGIN` yourself.

## The approval was given but this folder does not know

`expired` and `nothing_to_resume` can both mean that the owner approved and the server is live, but this folder never got the result. Another deploy from a new folder would then make a second server. So first ask the owner to look for the project in their Vayro dashboard.

- **It is there, and this is the same folder with `vayro.json` unchanged:** run `deploy` again. The same person approves once more, and Vayro returns the same project.
- **It is there, but the folder is new or the file has changed:** the project's **Your API** page shows the project ID and revision and can download `vayro.json`. Put that file in the folder, then run `npx vayro-cli deploy --project ID --expected-revision N --json`. The owner approves once more, and the endpoint stays the same.
- **It is not there:** nothing was published. Run `deploy` for a new link.

## Access is missing, expired or revoked

The live endpoint keeps working. Only this machine's access is gone. For `grant_revoked`, Vayro refused the saved access and the CLI deleted it, which can happen during a read such as `status`.

The way back is `deploy`, and the owner's approval also publishes the local `vayro.json`. So even if the user only wanted to read something, stop and explain this. Show them a preview, and deploy only if they agree. If the message says newer access was saved, run the same command again instead. Never ask for a token. `VAYRO_TOKEN` is for CI, and the user sets it themselves.

## Documentation review

For `human_review_required`, show the owner the local review command, or have them open `next.url`, choose **Import or enter API details**, then **Docs**. No device code is issued. Do not run `deploy --resume`. Only the owner should answer the prompts. The importer accepts local Markdown or text files and refuses symlinks anywhere in the path. A cancelled review leaves no new config.

## GraphQL review and errors

`import-graphql` stops with `human_review_required` in the same way. There is no dashboard review for it, so the owner has to run `next.resume` in their own terminal.

- **`graphql_not_imported`**: read the message. A custom scalar needs `--scalar NAME=string`, or `integer`, `number` or `boolean`. Never work around a refused query by writing the config yourself.
- **"changed after it was reviewed"** in `invalid_config`: undo the edit, or ask the owner to import and review the query again.
- **`graphql_unavailable`** from `deploy`: this Vayro server does not run GraphQL tools yet. Nothing was published. Tell the user and stop. Turning the tools off does not help. Do not replace them with REST tools that post to the GraphQL address.

## Revision conflict

Nothing was published. `revision` holds the current number, here called N.

1. Run `npx vayro-cli deploy --dry-run --expected-revision N --json`.
2. Show the user `data.diff`. Deploying replaces the other person's change with the local file.
3. Only if they agree, run `npx vayro-cli deploy --expected-revision N --json`.

Do not use `--expected-revision latest`. It skips the review. `releases` shows what the other person published.

## When `upstreamRead` fails

- **401**: the stored credential is wrong or expired. The owner replaces it in the Vayro dashboard, never in chat.
- **403**: the account is valid but has no access. Use a different test account, not an admin key.
- **404**: compare `baseUrl` and `path` with the deployed route.
- **429 or 5xx**: check the API itself. Do not retry in a loop.
- **`needs_signed_in_client`**: the server uses `passthrough` or `userKey`, or the check needs a person. The CLI cannot make this read. Ask the user to try it from a connected client, as `data.connect.verify` says.
- **`not_run`**: no read was made, so it is not a pass. Name a tool with `--tool`, and check the message for anything else it needs.

## Rollback

```sh
npx vayro-cli rollback VERSION --json
```

Run this only when asked. Use `releases` to find the version, and confirm it with the user first. If the result is `approval_required`, send the owner `next.url` and stop. They finish it in the dashboard, so there is no code and nothing to resume.

Rollback restores the earlier tools. It does not undo anything the tools did or restore old credentials. `vayro.json` is unchanged, so restore it from version control too, or the next deploy will publish the newer tools again.

## The skill and assistant settings

`npx vayro-cli agent status --json` shows which assistants in this project have this skill and whether it is current. `npx vayro-cli agent add --json` lists the files it would write and stops. Show the user the list, and add `--yes` only if they agree. `agent remove` takes out only what it added. If it answers `agent_conflict`, someone changed or wrote that file. Leave it, and let the user decide. If it answers `not_a_project`, change to the user's project folder first.

`agent add --mcp` also adds a read-only management server to the project's MCP config. Use it only if the user asks for it.

Install `vayro-cli` in the project first, with the user's agreement. Otherwise the entry points into npm's cache on this computer.

- **`management_mcp_missing`**: that server is installed together with the `vayro-cli` package and is not here. Installing `vayro-cli` again brings it back. Never guess another package name. Offer the skill on its own.
- **`mcp_config_unreadable`**: the MCP config has something that could get lost. Show the user `data.manual`, and let them add the entry. Do not rewrite the file for them.

## Reset

Do this only when asked.

1. `npx vayro-cli logout --json` revokes the access stored on this machine and forgets any pending approval. Do this first, while the CLI still knows the project. It does not revoke a token set in `VAYRO_TOKEN`.
2. Delete `.vayro/project.json` to unlink the folder. The next deploy then asks to create a new project with a new endpoint, which the plan's project limit may refuse. To get access back to the same project, skip this step.
3. If the CLI was installed in the project, uninstall it if it is no longer needed.

None of these steps takes the endpoint offline. The owner does that in the Vayro dashboard.
