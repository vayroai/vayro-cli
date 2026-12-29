# Vayro config diff action

Shows what a pull request changes in your Vayro config: tools added, removed, changed or turned on, plus the API address and auth. It compares files offline. It needs no Vayro account, secret or token, and it never deploys.

The diff goes in the job summary. The check itself shows one line with counts.

## Use it

Add this to a workflow in the repository that holds the config. Replace both `<commit-sha>` values with full commit SHAs you have reviewed.

```yaml
name: Vayro config
on:
  pull_request:
    paths: [vayro.json]
permissions:
  contents: read
jobs:
  diff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<commit-sha>
        with:
          fetch-depth: 2
          persist-credentials: false
      - uses: vayroai/vayro-cli/actions/vayro-diff@<commit-sha>
        with:
          config: vayro.json
```

For a YAML config, change both `paths` and `config` to its name, such as `vayro.yaml`.

| Input | Default | Meaning |
|---|---|---|
| `config` | `vayro.json` | Config path from the repository root: `.json`, `.yaml` or `.yml`. The Vayro CLI reads the same formats |

| Output | Meaning |
|---|---|
| `changed` | `true` when the effective config changes. Formatting and key order do not count |
| `requires-approval` | `true` when the change adds or widens access compared with the base branch |

An invalid config fails the check. A change that needs approval does not, so a reviewer decides.

## Keep it safe

- Use the `pull_request` event only. The action refuses `pull_request_target` and every other event.
- Keep `contents: read` and give the job no secrets.
- Reference the action by repository and SHA. With `uses: ./actions/vayro-diff`, a pull request could change the action's code. The action refuses to run from the checkout, but a changed copy could drop that check.
- Do not run install, build or other project code before it in the same job. An earlier step could replace `git` or the checkout.

The action reads the config from Git commits, not from the working tree, and treats it as data. Links are refused. Text from the pull request appears only inside a code block in the summary, with invisible characters escaped, and never in the log.

## What it cannot tell you

It compares the pull request with its base branch, not with the live project. If someone deployed another version, run `vayro deploy --dry-run` before you deploy. Vayro makes the final decision about approval.

## Development

```sh
npm ci
npm run typecheck
npm run build   # commit dist/; a test fails when index.mjs is out of date
npm test        # synthetic local Git repositories
```

The YAML and JSON parsing comes from `packages/cli/src/structured.ts`, so a change there also needs a rebuild here.
