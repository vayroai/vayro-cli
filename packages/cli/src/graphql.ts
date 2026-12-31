import { lstatSync } from "node:fs";
import { extname } from "node:path";
import { graphqlCandidates, graphqlConfigTools, reviewGraphqlBinding, splitGraphql } from "../../core/src/graphql";
import { planGraphql, reviewDigest } from "../../core/src/importers/assisted";
import type { GraphqlDraft, GraphqlInput, ScalarMapping } from "../../core/src/importers/assisted";
import type { Auth, Config, GraphqlTool, Issue } from "../../core/src/types";
import { accept, describe, issueText, parseStructured } from "./config";
import { command, refuseNewConfig, type Context } from "./context";
import { writeNew } from "./files";
import { authText, label, parseSelection, read, readAuth, terminal, usage } from "./review";
import { configNext } from "./next";
import { shellQuote } from "./safe";
import { CliError, EXIT, type Next, type Outcome } from "./types";

export type GraphqlOptions = {
  files: string[]; queries?: string; scalars?: string[]; create: boolean; name?: string; endpoint?: string; auth?: string;
};
type Draft = GraphqlDraft & { endpoint: string };
type Target = { name: string; auth: Auth; origin: string; path: string };

const QUERY_FILE = [".graphql", ".gql"];
const SCHEMA_FILE = [...QUERY_FILE, ".graphqls", ".json"];

function readScalars(values: string[] = []): Record<string, ScalarMapping> {
  return Object.fromEntries(values.map((value) => {
    const [, name, type] = /^([_A-Za-z]\w*)=(string|integer|number|boolean)$/.exec(value) ?? [];
    if (!name) throw usage("--scalar needs a name and a type, for example --scalar DateTime=string.");
    return [name, { type: type as ScalarMapping["type"] }];
  }));
}

function readEndpoint(value: string | undefined): URL {
  if (!value) throw usage("Say where the GraphQL API is, for example --endpoint https://api.example.com/graphql.");
  try {
    return new URL(value);
  } catch {
    throw usage("--endpoint must be an https:// URL.");
  }
}

function refused(errors: Issue[]): CliError {
  const more = errors.length > 5 ? `; and ${errors.length - 5} more` : "";
  return new CliError("graphql_not_imported", `Could not import the queries. ${errors.slice(0, 5).map(issueText).join("; ")}${more}`, EXIT.invalid, {
    data: { issues: errors },
  });
}

/** The plans as they would look in a config. They have no digest, so no config can hold them yet. */
const unreviewed = ({ plans }: Draft, { path }: Target): GraphqlTool[] => plans.map((plan) => ({
  id: plan.id, name: plan.name, title: plan.title, description: plan.description, method: "POST", path, parameters: [],
  effect: "read", enabled: false,
  graphql: { operationName: plan.operationName, query: plan.query, variables: plan.variablesSchema, digest: "" },
}));

const configOf = ({ name, auth, origin }: Target, tools: GraphqlTool[]): Config =>
  ({ version: 1, name, upstream: { baseUrl: origin, auth }, tools });

/**
 * Previews queries for a GraphQL API, or creates a config after a person has
 * reviewed them at a terminal. The schema comes from a local file. The API is
 * never contacted. As with docs, no option counts as a confirmation.
 */
export async function graphql(context: Context, options: GraphqlOptions): Promise<Outcome> {
  if (options.files.length !== 1) throw usage("Name one schema file, for example: vayro import-graphql schema.graphql.");
  const url = readEndpoint(options.endpoint);
  const auth = readAuth(options.auth);
  if (!auth) throw usage("Say how the API is called: --auth none or --auth bearer.");
  const scalars = readScalars(options.scalars);

  const file = read(context, options.files[0], SCHEMA_FILE);
  const schema: GraphqlInput["schema"] = extname(file.path).toLowerCase() === ".json"
    ? { format: "introspection", data: parseStructured(file.text, file.path) }
    : { format: "sdl", text: file.text };
  let source;
  if (options.queries === undefined) {
    source = graphqlCandidates(schema, Object.keys(scalars));
    if (!source.ok) throw refused(source.errors);
  } else {
    const { path, text } = read(context, options.queries, QUERY_FILE);
    source = { queries: splitGraphql(text, label(context.io.cwd, path)), skipped: [] };
  }
  if (!source.queries.length) throw refused([...source.skipped, { path: "", message: "No query was found." }]);

  // `href` for a valid address, and the caller's text otherwise, so that the planner can say what is wrong.
  const target: Target = { name: options.name ?? url.hostname, auth, origin: url.origin, path: url.pathname };
  const endpoint = url.search || url.hash || url.username || url.password ? options.endpoint! : `${target.origin}${target.path}`;
  const planned = planGraphql({ schema, endpoint, scalars, operations: source.queries.map(({ at: _, ...query }) => query) });
  const located = (issues: Issue[]) => issues.map(({ path, message }) => {
    const index = /^operations\[(\d+)\]$/.exec(path)?.[1];
    return { path: index === undefined ? path : source.queries[Number(index)].at, message };
  });
  if (!planned.ok) throw refused(located(planned.errors));
  const draft: Draft = { ...planned.draft, endpoint, skipped: [...source.skipped, ...located(planned.draft.skipped)] };

  const placeholders = draft.plans.filter(({ description, operationName }) => description === `Run the reviewed GraphQL query ${operationName}.`).length;
  const warnings = placeholders ? [
    `${placeholders} of ${draft.plans.length} queries have a placeholder description, which tells an assistant nothing. ` +
    "Write the queries in a file for --queries, with a # comment above each one that says what it returns. It cannot be changed after the import.",
  ] : [];
  const { digest: _digest, ...described } = describe({ config: configOf(target, unreviewed(draft, target)), digest: "", warnings: [] });
  const data = {
    endpoint,
    ...described,
    // What a person has to confirm for each query, by tool name.
    confirm: Object.fromEntries(draft.plans.map((plan) => [plan.name, plan.review])),
    skipped: draft.skipped,
  };
  const args = [
    options.files[0].startsWith("-") ? `./${options.files[0]}` : options.files[0],
    ...([["endpoint", options.endpoint], ["auth", options.auth], ["queries", options.queries], ["name", options.name]] as const)
      .flatMap(([key, value]) => (value === undefined ? [] : [`--${key}=${value}`])),
    ...(options.scalars ?? []).map((value) => `--scalar=${value}`),
  ];
  const next: Next = {
    action: "human_review", message: "A person reviews each query by running this in their own terminal. Do not answer the review for them.",
    resume: command(context, `import-graphql ${args.map(shellQuote).join(" ")} --create`),
  };
  if (!options.create) return { ok: true, state: "graphql_previewed", warnings, data, next };

  if (lstatSync(context.file, { throwIfNoEntry: false })) {
    throw new CliError("file_exists", `${context.file} already exists. Choose an unused --file path.`, EXIT.invalid);
  }
  refuseNewConfig(context);
  if (!context.interactive) {
    throw new CliError("human_review_required", "A person has to review these queries. Ask them to run the command in their own terminal.",
      EXIT.approval, { state: "review_required", warnings, data, next });
  }

  const reviewed = await review(context, draft, target, warnings);
  const created = await accept(context.io.core, context.io.core.validateConfig(reviewed), "The reviewed config");
  writeNew(context.file, `${JSON.stringify(created.config, null, 2)}\n`);
  return {
    ok: true, state: "drafted", warnings: created.warnings,
    data: { file: context.file, ...describe(created) },
    next: configNext(context, created),
  };
}

/** Shows each chosen query in full. Closing the prompt at any point stops the import. */
async function review(context: Context, draft: Draft, target: Target, warnings: string[]): Promise<Config> {
  // Taken before anything is shown, so the answers can only apply to this draft.
  const digest = await reviewDigest(draft);
  const { say, ask, yes, cancelled, issues } = terminal(context);
  const { plans } = draft;

  say(`Review the import into ${context.file}. Every tool starts off.`);
  issues("Skipped", draft.skipped);
  issues("Check these details", warnings.map((message) => ({ path: "", message })));
  say();
  say(`Name: ${target.name}`);
  for (const [name, value] of [["API address", draft.endpoint], ["Credential", authText(target.auth)]]) {
    say(`${name}: ${value}`);
    if (!await yes("  Is this correct?")) throw cancelled("Pass the right --endpoint and --auth.");
  }

  say();
  say("Queries");
  plans.forEach((plan, i) => say(`  ${i + 1}. ${plan.name}  ${plan.title}`));
  let selected: number[] | null = null;
  while (!selected) selected = parseSelection(await ask("Numbers to import, such as 1,3-5:"), plans.length);

  const confirmed = new Map<string, string[]>();
  for (const i of selected) {
    const plan = plans[i];
    const { properties, required = [] } = plan.variablesSchema as { properties: Record<string, unknown>; required?: string[] };
    say();
    say(`${plan.name}  ${plan.title}`);
    say(`Description: ${plan.description}`);
    say("Query, sent exactly as shown:");
    for (const line of plan.query.split("\n")) say(`  ${line}`);
    const inputs = Object.entries(properties);
    say(inputs.length ? "Inputs an assistant can set:" : "Inputs: none");
    for (const [name, schema] of inputs) say(`  ${name}, ${required.includes(name) ? "required" : "optional"}, ${JSON.stringify(schema)}`);
    const answers: string[] = [];
    for (const item of plan.review) {
      say(item);
      if (!await yes("  Do you accept this?")) break;
      answers.push(item);
    }
    if (answers.length === plan.review.length) confirmed.set(plan.id, answers);
    else say("Left out.");
  }
  if (!confirmed.size) throw cancelled("No query was accepted.");
  say();
  if (!await yes(`Create ${context.file} with ${confirmed.size} tool${confirmed.size === 1 ? "" : "s"}, all off?`)) throw cancelled();

  const result = await reviewGraphqlBinding(draft, {
    digest,
    plans: Object.fromEntries(plans.map(({ id }) => [id, { accept: confirmed.has(id), confirmed: confirmed.get(id) }])),
  });
  if (!result.ok) throw refused(result.errors);
  return configOf(target, graphqlConfigTools(result.binding, target.path));
}
