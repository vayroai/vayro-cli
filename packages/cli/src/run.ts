import { basename, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { agent, assistantRoot, inAgent } from "./agent";
import { Api } from "./api";
import { doctor, init, logout, preview, rollback, status, test } from "./commands";
import { projectRoot } from "./config";
import type { Context } from "./context";
import { discover } from "./discover";
import { docs } from "./docs";
import { deploy } from "./deploy";
import { graphql } from "./graphql";
import { activity, releases } from "./history";
import { errorNext } from "./next";
import { render } from "./render";
import { apiOrigin, isId, PRODUCTION_ORIGIN, Redactor, shellQuote } from "./safe";
import { setup } from "./setup";
import { Store } from "./state";
import { CliError, EXIT, type Io, type Outcome, type Output } from "./types";

export const HELP = `Usage: vayro <command> [options]

  setup                     Go from an API to a live MCP server, one question at a time.
                              Runs on its own as "vayro" too, and carries on from where
                              the project is. Without a terminal it asks nothing and
                              prints the current state and the next step. Contacts Vayro
                              only to deploy, or when the project is already live
    --tools <name,name>       Before the first deploy, turn on these tools and turn off
                              every other one. Asks first if someone had turned one on
  discover                  Scan the current directory offline for API routes
    --app <id>                Select one detected app
    --draft                   Create a new config with every tool off. Requires
                              --name <name> --base-url <url> --auth none|bearer
  import-docs <file>...     Preview API operations found in Markdown or text. Offline
    --extraction <file>       Use operations a local agent extracted (JSON)
    --base-url <url>          API address, if the docs do not state one
    --auth none|bearer        Credential, if the docs do not state one
    --name <name>             Name for the config
    --create                  Review in this terminal, then create a new config
                              with every tool off. A person has to answer
  import-graphql <schema>   Preview queries for a GraphQL API from a local schema file,
                              SDL or saved introspection JSON. Offline
    --endpoint <url>          GraphQL address. Required
    --auth none|bearer        Credential. Required
    --queries <file>          Use the named queries in this file instead of one
                              simple query per field
    --scalar <name>=<type>    Read a custom scalar as string, integer, number or
                              boolean. Repeat for more
    --name <name>             Name for the config
    --create                  Review in this terminal, then create a new config
                              with every tool off. A person has to answer
  init                      Check the config here. To write one, name where it comes from
    --config <file>           Start from an existing Vayro config (JSON or YAML)
    --openapi <file>          Import a local OpenAPI document (JSON or YAML) with every
                              tool off
    --base-url <url>          With --openapi, the API address to use
    --sample                  Write the sample config, a placeholder API
    --force                   Replace an existing file. With --openapi, tools that were on
                              stay on
  preview                   Show tools, access and missing values. Offline
  deploy                    Publish, asking the owner to approve in a browser when needed.
                              Without a terminal it prints the link and exits with 3
    --dry-run                 Show what would change without publishing
    --resume                  Collect the result of a pending approval
    --timeout <seconds>       How long to wait for approval. With --resume and no
                              terminal, the default is 60
    --expected-revision <n>   Revision this change replaces, or "latest"
    --project <id>            Use a project already created in the dashboard
    --no-open                 Do not open a browser
  status                    Show the live revision and endpoint
  releases                  List published versions, who published them and what changed
  activity                  List recent releases, checks and tool calls
  test                      Check the live endpoint
    --tool <name>             Also call this enabled read tool
    --arguments <json>        Arguments for that tool
  rollback <version>        Publish an earlier version again
    --expected-revision <n>   Revision this change replaces, or "latest"
  logout                    Revoke and forget this project's access grant
  doctor                    Check the local setup. Offline
  agent <action>            Give an AI assistant the Vayro skill in this project. Actions
                              are add, remove and status. Shows every file and asks
                              before it changes one. Offline
    --client <name>           claude, cursor, codex or all. Default: those in use here
    --mcp                     With add, also add the read-only management MCP server to
                              the project's MCP config. It is installed with this package
    --yes                     Do it without asking. Never replaces a skill file Vayro did
                              not write. An MCP config that is already there gets
                              Vayro's one entry and no other change, or is left alone

Options for every command:
  -f, --file <path>         Config file (default: vayro.json)
  --json                    Print one JSON object and ask nothing. The default when
                              output is not a terminal or an AI assistant runs this
  -h, --help                Show this help
  -v, --version             Show the version

Environment:
  VAYRO_TOKEN               Management token for CI
  VAYRO_API_ORIGIN          Use another Vayro API. Only set this to an origin you trust

Exit codes: 0 success, 1 failed, 2 invalid config or usage, 3 approval pending or required,
4 denied or expired, 5 revision conflict, 6 access grant missing or revoked
`;

type Options = NonNullable<ParseArgsConfig["options"]>;
const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const COMMANDS: Record<string, Options> = {
  setup: { tools: text },
  discover: { app: text, draft: flag, name: text, "base-url": text, auth: text },
  "import-docs": { extraction: text, "base-url": text, auth: text, name: text, create: flag },
  "import-graphql": {
    endpoint: text, auth: text, queries: text, scalar: { type: "string", multiple: true }, name: text, create: flag,
  },
  init: { config: text, openapi: text, "base-url": text, sample: flag, force: flag },
  preview: {},
  deploy: { "dry-run": flag, resume: flag, timeout: text, "expected-revision": text, "no-open": flag, project: text },
  status: {},
  releases: {},
  activity: {},
  test: { tool: text, arguments: text },
  rollback: { "expected-revision": text },
  logout: {},
  doctor: {},
  agent: { client: text, mcp: flag, yes: flag },
};

/** What an assistant or a script runs first. It works before anything is installed, so it names the package. */
const START = "npx vayro-cli setup --json";

const usage = (message: string) => new CliError("usage", `${message} See vayro --help.`, EXIT.invalid);

function wholeNumber(value: string, name: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  const number = /^\d{1,15}$/.test(value) ? Number(value) : NaN;
  if (!(number >= minimum && number <= maximum)) throw usage(`${name} must be a whole number of at least ${minimum}.`);
  return number;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const redactor = new Redactor();
  redactor.add(io.env.VAYRO_TOKEN);
  const json = argv.includes("--json") || !io.stdoutTTY || inAgent(io.env);
  // Someone who types only "vayro" at a terminal wants to be shown the way. A script gets the usage error.
  const [name = !json && io.stdinTTY ? "setup" : "", ...rest] = argv;
  if (["--help", "-h", "help"].includes(name)) {
    io.stdout(HELP);
    return EXIT.ok;
  }
  if (name === "--version" || name === "-v") {
    io.stdout(`${io.version}\n`);
    return EXIT.ok;
  }
  const known = Object.hasOwn(COMMANDS, name);

  const retry = ["vayro", ...argv.filter((arg) => arg !== "--json").map(shellQuote)].join(" ");

  let outcome: Outcome;
  try {
    if (!known) throw usage(name && !name.startsWith("-") ? `Unknown command: ${name}.` : `Choose a command. To set up the API in this folder, run ${START}.`);
    let parsed;
    try {
      parsed = parseArgs({
        args: rest, allowPositionals: ["rollback", "import-docs", "import-graphql", "agent"].includes(name), strict: true,
        options: { ...COMMANDS[name], file: { type: "string", short: "f" }, json: flag, help: { type: "boolean", short: "h" } },
      });
    } catch (error) {
      throw usage(error instanceof Error ? error.message : "Invalid options.");
    }
    if (parsed.values.help) {
      io.stdout(HELP);
      return EXIT.ok;
    }
    outcome = await dispatch(name, parsed.values, parsed.positionals, io, redactor, json, retry);
  } catch (error) {
    outcome = failure(error, io);
    if (!outcome.next && !known && (!name || name.startsWith("-"))) outcome.next = { action: "run_command", message: "Run this in the folder that holds the API's code. It changes nothing, and says where the project is and what to do next.", resume: START };
    outcome.next ??= errorNext(outcome.error!.code, error instanceof CliError ? error.status : undefined, { retry, origin: originOf(io) });
  }

  const { exit, ...fields } = outcome;
  const output: Output = redactor.deep({
    schema: "vayro.cli/1", command: known ? name : "", ok: false, projectId: null, revision: null, endpoint: null,
    checks: [], warnings: [], error: null, next: null, ...fields,
  });
  io.stdout(json ? `${JSON.stringify(output)}\n` : render(output));
  return exit ?? (output.ok ? EXIT.ok : EXIT.failed);
}

const originOf = (io: Io) => {
  try {
    return apiOrigin(io.env);
  } catch {
    return PRODUCTION_ORIGIN;
  }
};

function failure(error: unknown, io: Io): Outcome {
  if (error instanceof CliError) {
    return { state: "failed", ...error.extra, ok: false, exit: error.exit, error: { code: error.code, message: error.message } };
  }
  // Unexpected errors can quote file contents or requests, so only the type is shown.
  io.stderr(`Unexpected ${error instanceof Error ? error.name : "error"}.\n`);
  return { state: "failed", ok: false, exit: EXIT.failed, error: { code: "internal_error", message: "The CLI hit an unexpected error." } };
}

async function dispatch(
  name: string, values: Record<string, unknown>, positionals: string[], io: Io, redactor: Redactor, json: boolean, retry: string,
): Promise<Outcome> {
  const string = (key: string) => values[key] as string | undefined;
  const file = string("file") ?? "vayro.json";
  if (!file) throw usage("--file needs a path.");
  const root = name === "agent" ? assistantRoot(io, retry) : projectRoot(io.cwd, file);
  const context: Context = {
    io, redactor, root,
    file: resolve(root, basename(file)),
    fileFlag: file === "vayro.json" ? "" : ` --file ${shellQuote(file)}`,
    retry,
    api: new Api(apiOrigin(io.env), io),
    store: new Store(io.home),
    interactive: !json && io.stdinTTY && io.stdoutTTY,
    progress: (message) => io.stderr(`${redactor.text(message)}\n`),
  };
  const requestedRevision = string("expected-revision");
  const expectedRevision = requestedRevision === undefined || requestedRevision === "latest"
    ? requestedRevision : wholeNumber(requestedRevision, "--expected-revision", 0);

  switch (name) {
    case "setup": return setup(context, { tools: string("tools") });
    case "agent": {
      if (positionals.length !== 1) throw usage("Use vayro agent add, vayro agent remove or vayro agent status.");
      return agent(context, { action: positionals[0], client: string("client"), mcp: !!values.mcp, yes: !!values.yes });
    }
    case "discover": return discover(context, { draft: !!values.draft, app: string("app"), name: string("name"), baseUrl: string("base-url"), auth: string("auth") });
    case "import-docs": return docs(context, {
      files: positionals, extraction: string("extraction"), create: !!values.create,
      name: string("name"), baseUrl: string("base-url"), auth: string("auth"),
    });
    case "import-graphql": return graphql(context, {
      files: positionals, queries: string("queries"), scalars: values.scalar as string[] | undefined, create: !!values.create,
      name: string("name"), endpoint: string("endpoint"), auth: string("auth"),
    });
    case "init": return init(context, { config: string("config"), openapi: string("openapi"), baseUrl: string("base-url"), sample: !!values.sample, force: !!values.force });
    case "preview": return preview(context);
    case "deploy": {
      const timeout = string("timeout");
      if (values["dry-run"] && values.resume) throw usage("Use either --dry-run or --resume.");
      if (values.resume && requestedRevision !== undefined) throw usage("--resume uses the revision already awaiting approval.");
      const project = string("project");
      if (project !== undefined && !isId(project)) throw usage("--project needs a project id.");
      if (project !== undefined && values.resume) throw usage("--resume already knows its project.");
      return deploy(context, {
        dryRun: !!values["dry-run"], resume: !!values.resume, open: !values["no-open"], expectedRevision, project,
        ...(timeout === undefined ? {} : { timeout: wholeNumber(timeout, "--timeout", 0, 86_400) }),
      });
    }
    case "status": return status(context);
    case "releases": return releases(context);
    case "activity": return activity(context);
    case "test": return test(context, { tool: string("tool"), arguments: string("arguments") });
    case "rollback": {
      if (positionals.length !== 1) throw usage("Name one version, for example: vayro rollback 3.");
      return rollback(context, wholeNumber(positionals[0], "The version", 1), expectedRevision);
    }
    case "logout": return logout(context);
    default: return doctor(context);
  }
}
