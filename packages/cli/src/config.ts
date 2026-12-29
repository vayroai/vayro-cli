import { dirname, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { canonicalJson, sha256Hex } from "../../core/src/canonical";
import { graphqlOf } from "../../core/src/graphql";
import type { Config, Issue, Tool, Validation } from "../../core/src/types";
import { readInput } from "./files";
import { InvalidSyntax, parseText } from "./structured";
import { CliError, EXIT, type Core } from "./types";

export type Loaded = { config: Config; digest: string; warnings: string[] };

export const issueText = (issue: Issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message);

export function parseStructured(text: string, path: string): unknown {
  try {
    return parseText(text, path);
  } catch (error) {
    if (error instanceof InvalidSyntax) throw new CliError("invalid_input", `${path} ${error.message}.`, EXIT.invalid);
    throw error;
  }
}

export async function accept(core: Core, result: Validation, source: string): Promise<Loaded> {
  if (!result.ok) {
    const shown = result.errors.slice(0, 10).map(issueText).join("; ");
    const more = result.errors.length > 10 ? `; and ${result.errors.length - 10} more` : "";
    throw new CliError("invalid_config", `${source} is not valid. ${shown}${more}`, EXIT.invalid, { data: { issues: result.errors } });
  }
  try {
    core.compileConfig(result.config);
  } catch (error) {
    throw new CliError("invalid_config", `${source} could not be compiled. ${error instanceof Error ? error.message : ""}`.trim(), EXIT.invalid);
  }
  return {
    config: result.config,
    digest: await sha256Hex(canonicalJson(result.config)),
    warnings: result.warnings.map(issueText),
  };
}

export async function loadConfig(core: Core, path: string): Promise<Loaded> {
  let text: string;
  try {
    text = readInput(path);
  } catch (error) {
    if (error instanceof CliError && error.code === "file_not_found") {
      throw new CliError(error.code, `${error.message}. Find your routes with vayro discover, import an OpenAPI file with vayro init --openapi <file>, or write a sample with vayro init.`, error.exit, {
        next: { action: "run_command", message: "There is no config here yet. Look for the API's routes. This reads files and writes nothing.", resume: "vayro discover" },
      });
    }
    throw error;
  }
  const loaded = await accept(core, core.validateConfig(parseStructured(text, path)), path);
  const undescribed = loaded.config.tools.filter((tool) => tool.enabled && placeholder(tool));
  loaded.warnings.push(...undescribed.map(({ name }) => `${name} is on, but its description is only the request line or its name. Say what it returns.`));
  return loaded;
}

const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9/{}]+/g, " ").trim();
/** What an import writes when the source has no description. An assistant cannot choose a tool from it. */
export function placeholder({ description, method, path, name }: Tool): boolean {
  const text = words(description);
  return [`${method} ${path}`, path, name].some((label) => words(label) === text) || /^(?:todo|tbd|fixme|placeholder)\b/.test(text);
}

export function projectRoot(cwd: string, file: string): string {
  const dir = dirname(resolve(cwd, file));
  try {
    return realpathSync(dir);
  } catch {
    throw new CliError("file_not_found", `Directory not found: ${dir}`, EXIT.invalid);
  }
}

export function describe({ config, digest }: Loaded): Record<string, unknown> {
  const { auth } = config.upstream;
  return {
    name: config.name,
    digest,
    upstream: config.upstream.baseUrl,
    auth: auth.mode,
    // What the owner still has to supply. Values are entered in the browser, never here.
    bindings: auth.mode === "static" ? [{ secretRef: auth.secretRef, header: auth.header }] : [],
    ...(auth.mode === "userKey" ? { userKey: { header: auth.header } } : {}),
    tools: config.tools.map((tool) => {
      const query = graphqlOf(tool);
      const { properties = {}, required = [] } = (query?.variables ?? {}) as { properties?: object; required?: string[] };
      return {
        id: tool.id, name: tool.name, title: tool.title, request: `${tool.method} ${tool.path}`,
        effect: tool.effect, enabled: tool.enabled,
        ...(query ? { graphql: { operationName: query.operationName, query: query.query } } : {}),
        parameters: query
          ? Object.keys(properties).map((name) => ({ name, in: "variable", required: required.includes(name) }))
          : tool.parameters.map((parameter) => ({ name: parameter.name, in: parameter.in, required: parameter.required })),
      };
    }),
  };
}
