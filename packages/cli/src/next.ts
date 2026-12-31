import type { Auth, Config, Tool } from "../../core/src/types";
import { describe, placeholder, type Loaded } from "./config";
import { command, isLinked, type Context } from "./context";
import { EXIT, type Next, type Outcome } from "./types";

/**
 * What a person or an assistant should do next, in one place, so every command gives the same answer.
 *
 * `message` says what to do and why. `ask` is a question only the person can answer, and `resume` is the
 * command to run once it is dealt with. Text in <angle brackets> has to be replaced.
 */
export const runNext = (context: Pick<Context, "fileFlag">, text: string, message: string): Next =>
  ({ action: "run_command", message, resume: command(context, text) });

/** The answer decides upstream.auth, and nothing in the code can answer it. */
export const IDENTITY_QUESTION = "And whose data does it return: the same public data for everyone, the data of one shared account, or each customer's own? If it is each customer's own, do they have their own API key or sign in with OAuth?";

export const nothingOn = (config: Config) => !config.tools.some((tool) => tool.enabled);

const request = (tool: Tool) => `${tool.name} (${tool.method} ${tool.path})`;
export function listTools(tools: Tool[], limit = 5): string {
  const names = tools.slice(0, limit).map(request);
  return tools.length > limit ? `${names.join(", ")} and ${tools.length - limit} more` : names.join(", ");
}

/** Whose data people see, in the words the approval has to be based on. */
export function identity(auth: Auth): string {
  switch (auth.mode) {
    case "none": return "No credential is sent, so anyone who connects can read it.";
    case "static": return `Everyone who connects uses the one account behind ${auth.secretRef} and sees the same data.`;
    case "userKey": return "Each person adds their own API key and sees what that key allows.";
    case "passthrough": return "Each person signs in to the API and sees what it allows them.";
  }
}

/** Pass-through and personal keys: only a signed-in person can make a read, so the CLI cannot test one. */
export const needsPerson = (auth: Auth) => auth.mode === "passthrough" || auth.mode === "userKey";

/** Reserved names, which never lead to a real API. They come from samples and docs. */
export function placeholderAddress(baseUrl: string): boolean {
  const host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, "");
  return /(?:^|\.)example\.(?:com|net|org)$|\.(?:example|test|invalid)$/.test(host);
}

export type Stage = "no_tools_enabled" | "tools_not_chosen" | "needs_description" | "needs_address" | "ready_to_deploy";

/**
 * How far a config has come. On an existing project every tool may be off, because that is how an
 * owner shuts a server down. On a first install it means nobody has chosen anything yet.
 */
export function stageOf(context: Context, { config }: Loaded, live: boolean): Stage {
  if (!live && nothingOn(config)) return "no_tools_enabled";
  if (!live && !isChosen(context, config)) return "tools_not_chosen";
  if (config.tools.some((tool) => tool.enabled && placeholder(tool))) return "needs_description";
  if (!live && placeholderAddress(config.upstream.baseUrl)) return "needs_address";
  return "ready_to_deploy";
}

/** One tool is confirmed by the question before a deploy. Several have to be named by the person. */
function isChosen(context: Context, config: Config): boolean {
  const on = config.tools.filter((tool) => tool.enabled);
  if (on.length < 2) return true;
  const chosen = new Set(context.store.choice(context.file));
  return on.every(({ id }) => chosen.has(id));
}

export function chooseTool(context: Context, { config }: Loaded): Next {
  const { auth } = config.upstream;
  const reads = config.tools.filter((tool) => tool.effect === "read");
  const question = reads.length
    ? `Which read should an assistant have first: ${listTools(reads)}?`
    : `This config has only tools that change data: ${listTools(config.tools)}. Which one do you want an assistant to have?`;
  const shared = auth.mode === "static"
    ? " If each customer must see only their own data, stop and change upstream.auth first." : "";
  return {
    action: "ask_person",
    message: `Every tool is off, so there is nothing to deploy yet. Have the person choose one read and confirm who can see its data. Do not choose for them.${shared}`,
    ask: `${question} ${identity(auth)} Is that right for the people who will connect?`,
    resume: command(context, "setup --tools <name>"),
  };
}

/** The step a config needs now. */
export function configNext(context: Context, loaded: Loaded, live = isLinked(context)): Next {
  const { config } = loaded;
  const { auth, baseUrl } = config.upstream;
  const on = config.tools.filter((tool) => tool.enabled);
  switch (stageOf(context, loaded, live)) {
    case "no_tools_enabled": return chooseTool(context, loaded);
    case "tools_not_chosen": return {
      action: "ask_person",
      message: `${on.length} tools are on, and nobody has chosen them here. A first release starts with one read. Have the person pick it, set "enabled" to false on the others in ${context.file}, then run the command below. Only if the person asks for several, run ${command(context, "setup --tools <name,name>")} with those names instead.`,
      ask: `${on.some((tool) => tool.effect === "read") ? `Which one read should an assistant have first: ${listTools(on.filter((tool) => tool.effect === "read"))}?` : `Every tool that is on can change data: ${listTools(on)}. Which one do you want an assistant to have?`} ${identity(auth)} Is that right for the people who will connect?`,
      resume: command(context, "preview"),
    };
    case "needs_description": {
      const tools = on.filter(placeholder);
      const names = tools.map(({ name }) => name).join(", ");
      // A reviewed query covers its description, so editing the file would make the tool invalid.
      return tools.some((tool) => "graphql" in tool)
        ? { action: "edit_config", message: `The description of ${names} says nothing about what comes back. Put a # comment above the query, import it again and have the person review it.` }
        : {
          action: "edit_config",
          message: `Write a real description for ${names} in ${context.file}: say what comes back and what is left out. The current text is a placeholder, which tells an assistant nothing.`,
          resume: command(context, "preview"),
        };
    }
    case "needs_address": return {
      action: "ask_person", message: `${baseUrl} is a placeholder. Put the real address in upstream.baseUrl.`,
      ask: "What is the public https:// address of this API? Vayro calls it from the internet, so localhost does not work.",
      resume: command(context, "preview"),
    };
    default:
  }
  if (live) return runNext(context, "deploy --dry-run", nothingOn(config)
    ? "Every tool is off. Deploying this leaves the live server with nothing to offer. Compare it with the live release first."
    : "Compare this config with the live release. Nothing is published.");
  const off = config.tools.length - on.length;
  const changing = on.filter((tool) => tool.effect !== "read").map(({ name }) => name);
  const publish = {
    action: "ask_person",
    ask: `Publish ${listTools(on)} from ${baseUrl}? ${identity(auth)}${changing.length ? ` ${changing.join(", ")} can change data.` : ""}${off ? ` ${off} other tool${off === 1 ? " stays" : "s stay"} off.` : ""}`,
  };
  if (auth.mode === "passthrough") return {
    ...publish,
    message: "Pass-through needs a project whose sign-in the owner has set up in the dashboard. Ask for its project ID and revision, show the person what will be published, and deploy only after they agree.",
    url: `${context.api.origin}/projects/new`,
    resume: command(context, "deploy --project <project-id> --expected-revision <revision>"),
  };
  return {
    ...publish,
    message: `Show the person the address, who can see the data and which tools are on. Deploy only after they agree. The owner then approves it in a browser.${
      auth.mode === "userKey" ? " Personal keys may not be enabled on this account. If so, deploy answers user_keys_unavailable and publishes nothing." : ""}`,
    resume: command(context, "deploy"),
  };
}

/** A first install with nothing on. Publishing it would give the owner an empty server and a false success. */
export function nothingToDeploy(context: Context, loaded: Loaded, data: Record<string, unknown> = {}): Outcome {
  return {
    ok: false, exit: EXIT.invalid, state: "no_tools_enabled", warnings: loaded.warnings,
    error: { code: "no_tools_enabled", message: "No tool is on, so this would publish an empty server. Nothing was sent. Choose one read first." },
    data: { ...describe(loaded), ...data },
    next: chooseTool(context, loaded),
  };
}

export type Connection = { endpoint: string; clientsPage: string; steps: string[]; question: string; verify: string };

/** Something to type into the client. A named record makes it answerable, and only the owner knows a safe one. */
function firstQuestion(config: Config | null, read: Tool | undefined): string {
  if (!config || !read) return "Which tools do you have from this server? Use one that only reads, and show me what came back.";
  const needed = "graphql" in read ? [] : read.parameters.filter((parameter) => parameter.required).map((parameter) => parameter.name);
  return `Use the ${config.name} server to do this: ${read.title.replace(/[.?!\s]+$/, "")}${needed.length ? `, with ${needed.map((name) => `${name} <a test ${name} the owner picks>`).join(" and ")}` : ""}. Show me what came back.`;
}

/** How a customer starts using the server. A deployment is worth nothing until someone has. */
export function connection(context: Context, projectId: string, endpoint: string, config: Config | null): Connection {
  const page = `${context.api.origin}/projects/${projectId}`;
  const auth = config?.upstream.auth;
  const read = config?.tools.find((tool) => tool.enabled && tool.effect === "read");
  const question = firstQuestion(config, read);
  return {
    endpoint,
    clientsPage: `${page}/connect`,
    steps: [
      `The owner opens ${page}/connect. It has the steps for each AI client, with the address filled in, to follow or pass on to a customer.`,
      auth?.mode === "passthrough" ? "Customers sign in with the API's own OAuth server, which decides who gets in."
        : `At first only members of the Vayro workspace can sign in. Who else can connect is set on ${page}/auth, if the account has that option.`,
      ...(auth?.mode === "userKey" ? ["Each person adds their own API key on a Vayro page when they connect. Never collect keys for them."] : []),
    ],
    question,
    verify: `Connect one client, sign in as a real user and ask: "${question}" Check that ${read ? `it called ${read.name} and ` : ""}the answer is what that user should see. The CLI cannot sign in as a user, so it always reports client as not_run.`,
  };
}

export const connectNext = ({ clientsPage, verify }: Connection): Next =>
  ({ action: "connect_client", message: `Tell the person which checks passed and which did not run, then help them connect a client. ${verify}`, url: clientsPage });

/** Discovery only. A real read is a call to the customer's API, so it is never the automatic next step. */
export const testNext = (context: Context): Next =>
  runNext(context, "test", "Check that the endpoint lists the deployed tools. This does not call the API.");

/** Proposes one read and leaves the decision to the person. Null when no tool that is on can read. */
export function readNext(context: Context, config: Config): Next | null {
  const reads = config.tools.filter((tool) => tool.enabled && tool.effect === "read");
  const simple = reads.find((tool) => !("graphql" in tool) && !tool.parameters.some((parameter) => parameter.required));
  const read = simple ?? reads[0];
  return read ? {
    action: "ask_person",
    message: "Discovery alone does not show that the API answers. Ask before making a read: it is a real call to the API and counts towards the monthly limit.",
    ask: simple ? `May I make one real read from the API with ${request(simple)}?` : `Which test record may I read with ${read.name}?`,
    resume: command(context, `test --tool ${read.name}${simple ? "" : " --arguments <json>"}`),
  } : null;
}

/** What to do after a failure that did not already say. `retry` is the command that failed. */
export function errorNext(code: string, status: number | undefined, { retry, origin }: { retry: string; origin: string }): Next {
  const stop = (message: string, extra: Partial<Next> = {}): Next => ({ action: "ask_person", message: `Nothing was published. ${message}`, ...extra });
  switch (code) {
    case "usage": return { action: "run_command", message: "See the commands and their options.", resume: "vayro --help" };
    case "invalid_config": case "invalid_input":
      return { action: "edit_config", message: "Fix what error.message names, then run the same command again.", resume: retry };
    case "cancelled":
      return { action: "ask_person", message: "The person stopped this. Run it again only if they ask. It starts from the beginning, and a deploy can request a new approval.", resume: retry };
    case "network_error":
      return { action: "run_command", message: "Running the same command again is safe. If it fails twice, stop and tell the person.", resume: retry };
    case "file_exists":
      return { action: "run_command", message: "There is already a config here. Continue from it.", resume: "vayro setup" };
    case "unknown_app":
      return { action: "run_command", message: "List the apps found here and their IDs.", resume: "vayro discover" };
    case "unsafe_state": case "invalid_project_link": case "untrusted_api_origin": case "project_link_unwritable": case "state_unwritable":
      return { action: "run_command", message: "Check the local setup. Nothing is sent.", resume: "vayro doctor" };
    case "no_tools_enabled":
      return { action: "run_command", message: "Choose one read before deploying.", resume: "vayro setup" };
    case "user_keys_unavailable":
      return stop("Personal API keys are not enabled on this Vayro account. Tell the owner and stop. Do not switch to a shared credential, which would show everyone the same account.");
    case "graphql_unavailable":
      return stop("GraphQL tools are not enabled on this Vayro server. Tell the owner and stop.");
    case "passthrough_setup_required":
      return stop("The owner sets up pass-through sign-in in the dashboard first. Ask for that project's ID and revision.",
        { url: `${origin}/projects/new`, resume: "vayro deploy --project <project-id> --expected-revision <revision>" });
    case "auth_mode_mismatch": case "unsupported_project":
      return stop("The owner has to change this project in the dashboard, or use a new one.", { url: `${origin}/dashboard` });
    case "project_limit":
      return stop("The plan has no room for another project. The owner can upgrade, or name an existing project with --project.", { url: `${origin}/dashboard` });
    case "not_found":
      return { action: "ask_person", message: "Vayro does not know this project or version. On a first deploy it can mean this Vayro server does not have the CLI turned on. Tell the person. Do not change VAYRO_API_ORIGIN yourself." };
    case "invalid_token": case "invalid_api_origin":
      return { action: "ask_person", message: "The person corrects this environment variable themselves. Never ask for a token in chat.", resume: retry };
    default:
  }
  if (status === 429 || (status !== undefined && status >= 500)) {
    return { action: "run_command", message: "Vayro could not answer. Wait a few minutes, then run the same command once more.", resume: retry };
  }
  return { action: "review", message: "Deal with the cause in error.message, then run the same command again. If the cause is not clear, stop and tell the person.", resume: retry };
}
