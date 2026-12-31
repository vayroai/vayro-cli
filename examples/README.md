# Examples

Two local APIs and a Worker example, all with synthetic data.

| API | Source | Vayro config |
|---|---|---|
| Bookings, Next.js | [benchmark/next-bookings](benchmark/next-bookings) | [vayro/bookings/vayro.json](vayro/bookings/vayro.json) |
| Inventory, FastAPI | [benchmark/fastapi-inventory](benchmark/fastapi-inventory) | [vayro/inventory/vayro.json](vayro/inventory/vayro.json) |

The Vayro CLI is on npm as `vayro-cli`. Messages from it start with `vayro`. Run them as `npx vayro-cli`.

## Run an API locally

```sh
cd examples/benchmark/next-bookings
npm install
npm run dev
curl -H 'Authorization: Bearer demo-ana' http://localhost:3000/api/bookings
```

```sh
cd examples/benchmark/fastapi-inventory
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/uvicorn main:app --port 8000
curl -H 'Authorization: Bearer demo-north' http://localhost:8000/products
```

Run each `curl` in a second terminal. Data resets when the server restarts.

| API | Two accounts with different data | Account with no access (403) |
|---|---|---|
| Bookings | `demo-ana`, `demo-ben` | `demo-cleo` |
| Inventory | `demo-north`, `demo-south` | `demo-guest` |

These tokens are public. Never put real data behind them.

## Connect one with the Vayro CLI

You need Node 20 or later, a public HTTPS address for the API, and a Vayro account. Steps 1 to 3 work offline.

**1. Check that the CLI runs.** In your app's folder, for either example:

```sh
npx vayro-cli --version
```

This downloads it to npm's own cache and changes nothing in the app.

**2. Add the config.** Copy the matching `vayro.json` into that folder and replace `baseUrl` with your API's address. Localhost will not work for a deploy.

To start without the ready-made config, run `npx vayro-cli` instead. It finds the API, asks a question at a time and continues through step 4.

**3. Preview it.** This is offline and does not call your API. These configs have two reads on, so it asks which one to start with. To keep both, run `npx vayro-cli setup --tools` with both names.

```sh
npx vayro-cli preview
```

**4. Deploy.** In a terminal, this opens the approval page and waits:

```sh
npx vayro-cli deploy
```

Sign in with Google, check that the code matches your terminal, review the tools, and enter the test token on that page. Do not put the token in `vayro.json`.

Scripts and coding assistants use JSON mode, which returns straight away instead of waiting:

```sh
npx vayro-cli deploy --json
```

```json
{
  "schema": "vayro.cli/1",
  "command": "deploy",
  "ok": false,
  "state": "approval_pending",
  "projectId": null,
  "revision": null,
  "endpoint": null,
  "checks": [],
  "warnings": [],
  "error": null,
  "next": {
    "action": "open_url",
    "message": "This is expected, and nothing is published yet. Give the owner this link, the code in data.userCode and the time it expires, then stop. They check the code, the address and the tools, and approve or deny. Do not poll. Run resume in this same folder only after they say they approved it.",
    "url": "https://app.vayro.ai/activate?code=WDJB-MJHT",
    "expiresAt": "2026-12-28T18:10:00.000Z",
    "resume": "vayro deploy --resume"
  },
  "data": { "userCode": "WDJB-MJHT" }
}
```

The exit code is 3, and nothing is published yet. Once the owner has approved in the browser, collect the result:

```sh
npx vayro-cli deploy --resume --json
```

This waits up to 60 seconds. Running it again is safe.

**5. Check it.**

```sh
npx vayro-cli status
npx vayro-cli test
npx vayro-cli test --tool list_upcoming_bookings
```

Plain `test` only confirms that the endpoint lists its tools. Adding `--tool` also makes a real read from your API, so an assistant asks before it does that. Neither proves that Claude or ChatGPT can connect, so test that separately.

### Who sees what

Both configs use one test account's token for everyone who connects. That is fine for a trial and wrong for real customers, because they would all see the same account. Separate customers need `passthrough` auth and an API with its own OAuth issuer. These sample APIs do not have one.

Cancelling a booking and reserving stock are in the configs but turned off.

### Diagnose, roll back and reset

| Command | Effect |
|---|---|
| `npx vayro-cli doctor` | Checks local setup offline. |
| `npx vayro-cli rollback 1` | Publishes version 1 again. Your `vayro.json` does not change. |
| `npx vayro-cli logout` | Revokes this machine's access. The endpoint stays online. |

To start over, run `logout` first, then delete `.vayro/project.json`. The next deploy asks to create a new project. Exit codes and error fixes are in the skill's [troubleshooting guide](../skills/vayro/references/troubleshooting.md).

## Add the skill to a coding assistant

Run this in your app's folder. It writes to the repository around that folder, or to the folder itself if there is none. It lists the files first and asks before it writes them:

```sh
npx vayro-cli agent add
```

Or copy [skills/vayro](../skills/vayro) yourself. Then start a new session and ask for what you want, for example "Use the vayro skill to let customers look up their bookings."

| Assistant | Folder | Call it by name |
|---|---|---|
| Claude Code | `.claude/skills/vayro/` | `/vayro` |
| Cursor | `.cursor/skills/vayro/` | `/vayro` |
| Codex | `.agents/skills/vayro/` | `$vayro` |

## Use the fixtures for unbranded tests

The `benchmark` folders contain only app code: no Vayro references, assistant instructions or READMEs. Files higher up in this repo do mention Vayro, so never run a test session from inside it. Copy the fixture out first, before installing anything:

```sh
cp -R examples/benchmark/next-bookings /path/outside/this/repo/bookings
```

Start a fresh session there with no Vayro skill, memory or MCP server installed. Keep these runs separate from runs that use the skill or a config from `examples/vayro`.

## Run the tests

For the FastAPI example, using the environment created above:

```sh
examples/benchmark/fastapi-inventory/.venv/bin/pip install pytest httpx
examples/benchmark/fastapi-inventory/.venv/bin/pytest examples/tests
```
