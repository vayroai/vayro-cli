import { lstatSync } from "node:fs";
import { applyReview, importDocs, importExtracted, reviewDigest } from "../../core/src/importers/assisted";
import type { AssistedDraft, FieldProvenance, SourceDocument } from "../../core/src/importers/assisted";
import type { Parameter } from "../../core/src/types";
import { accept, describe, issueText, parseStructured } from "./config";
import { command, refuseNewConfig, type Context } from "./context";
import { writeNew } from "./files";
import { authText, label, parseSelection, read, readAuth, terminal, usage } from "./review";
import { configNext } from "./next";
import { shellQuote } from "./safe";
import { CliError, EXIT, type Next, type Outcome } from "./types";

export type DocsOptions = { files: string[]; extraction?: string; create: boolean; name?: string; baseUrl?: string; auth?: string };

const TEXT_FILE = [".md", ".markdown", ".mdx", ".txt"];

/**
 * Previews operations found in local docs, or creates a config after a person
 * has reviewed them at a terminal. Nothing given on the command line counts as
 * a confirmation, and the review itself has no non-interactive form.
 */
export async function docs(context: Context, options: DocsOptions): Promise<Outcome> {
  if (!options.files.length) throw usage("Name at least one Markdown or text file, for example: vayro import-docs guide.md.");
  const auth = readAuth(options.auth);
  const documents: SourceDocument[] = options.files.map((name) => {
    const { path, text } = read(context, name, TEXT_FILE);
    return { id: label(context.io.cwd, path), text };
  });
  const input = { documents, name: options.name, baseUrl: options.baseUrl, auth };
  let result;
  if (options.extraction === undefined) result = importDocs(input);
  else {
    const { path, text } = read(context, options.extraction, [".json"]);
    result = importExtracted({ ...input, extraction: parseStructured(text, path) });
  }
  if (!result.ok) {
    const { errors } = result;
    const more = errors.length > 5 ? `; and ${errors.length - 5} more` : "";
    const hint = errors.some((issue) => issue.path === "baseUrl") ? " Use --base-url." : "";
    throw new CliError("docs_not_imported", `Could not import the docs. ${errors.slice(0, 5).map(issueText).join("; ")}${more}${hint}`, EXIT.invalid, {
      warnings: result.warnings.map(issueText), data: { issues: errors },
    });
  }

  // An agent may have chosen the options, so where requests and credentials go is always confirmed.
  const draft: AssistedDraft = {
    ...result.draft,
    fields: result.draft.fields.map((field) => (field.path.startsWith("upstream.") ? { ...field, review: true } : field)),
  };
  const loaded = await accept(context.io.core, { ok: true, config: draft.config, warnings: [] }, "The imported draft");
  const warnings = draft.warnings.map(issueText);
  const data = {
    documents: documents.map(({ id }) => id),
    ...describe(loaded),
    // Descriptions are document text. They are shown only to the person reviewing them.
    fields: draft.fields,
    skipped: draft.skipped,
  };
  const args = [
    ...options.files.map((name) => (name.startsWith("-") ? `./${name}` : name)),
    ...([["extraction", options.extraction], ["name", options.name], ["base-url", options.baseUrl], ["auth", options.auth]] as const)
      .flatMap(([key, value]) => (value === undefined ? [] : [`--${key}=${value}`])),
  ];
  const next: Next = {
    action: "human_review",
    message: "A person reviews this import: they run the command below in their own terminal, or open next.url, choose \"Import or enter API details\", then Docs, and paste the text there. Do not answer the review for them.",
    url: `${context.api.origin}/projects/new`,
    resume: command(context, `import-docs ${args.map(shellQuote).join(" ")} --create`),
  };
  if (!options.create) return { ok: true, state: "docs_previewed", warnings, data, next };

  if (lstatSync(context.file, { throwIfNoEntry: false })) {
    throw new CliError("file_exists", `${context.file} already exists. Choose an unused --file path.`, EXIT.invalid);
  }
  refuseNewConfig(context);
  if (!context.interactive) {
    throw new CliError(
      "human_review_required",
      "A person has to review this import. Ask them to run the command in their own terminal, or to paste the docs on the New server page, under \"Import or enter API details\", then Docs.",
      EXIT.approval, { state: "review_required", warnings, data, next },
    );
  }

  const reviewed = await review(context, draft);
  const created = await accept(context.io.core, reviewed, "The reviewed config");
  writeNew(context.file, `${JSON.stringify(created.config, null, 2)}\n`);
  return {
    ok: true, state: "drafted", warnings: created.warnings,
    data: { file: context.file, ...describe(created) },
    next: configNext(context, created),
  };
}

/** Asks the person at the terminal. Closing the prompt at any point stops the import. */
async function review(context: Context, draft: AssistedDraft) {
  const { config, fields, skipped, warnings } = draft;
  // Taken before anything is shown, so the answers can only apply to this draft.
  const digest = await reviewDigest(draft);
  const { say, ask, yes, cancelled, issues } = terminal(context);
  const confirmed: string[] = [];
  const confirm = async (field: FieldProvenance, name: string, value: string) => {
    say(`${name}: ${value}`);
    say(`  ${source(field)}${field.note ? `. ${field.note}` : ""}`);
    if (!field.review) return true;
    if (!await yes("  Is this correct?")) return false;
    confirmed.push(field.path);
    return true;
  };

  say(`Review the import into ${context.file}. Every tool starts off.`);
  issues("Skipped", skipped);
  issues("Check these details", warnings);
  say();
  for (const field of fields.filter(({ path }) => !path.startsWith("tools["))) {
    const [name, value] = field.path === "name" ? ["Name", config.name]
      : field.path === "upstream.baseUrl" ? ["API address", config.upstream.baseUrl]
      : ["Credential", authText(config.upstream.auth)];
    if (!await confirm(field, name, value)) throw cancelled("Correct the docs, or pass --base-url or --auth.");
  }

  say();
  say("Operations");
  config.tools.forEach((tool, i) => say(`  ${i + 1}. ${tool.method} ${tool.path}  ${tool.title}`));
  let selected: number[] | null = null;
  while (!selected) selected = parseSelection(await ask("Numbers to import, such as 1,3-5:"), config.tools.length);

  const accepted = new Set<number>();
  for (const i of selected) {
    const tool = config.tools[i];
    const at = `tools[${i}].`;
    say();
    say(`${tool.method} ${tool.path}  as ${tool.name}`);
    let good = true;
    for (const field of fields.filter(({ path }) => path.startsWith(at))) {
      const key = field.path.slice(at.length);
      const index = /^parameters\[(\d+)\]$/.exec(key)?.[1];
      const [name, value] = index !== undefined ? ["Input", parameterText(tool.parameters[Number(index)])]
        : key === "path" ? ["Request", `${tool.method} ${tool.path}`]
        : key === "title" ? ["Title", tool.title]
        : key === "description" ? ["Description", tool.description]
        : key === "effect" ? ["Effect", tool.effect]
        : ["Inputs", "none"];
      good = await confirm(field, name, value);
      if (!good) break;
    }
    if (good) accepted.add(i);
    else say("Left out.");
  }
  if (!accepted.size) throw cancelled("No operation was accepted.");
  say();
  if (!await yes(`Create ${context.file} with ${accepted.size} tool${accepted.size === 1 ? "" : "s"}, all off?`)) throw cancelled();
  return applyReview(draft, {
    digest, confirmed,
    tools: Object.fromEntries(config.tools.map((tool, i) => [tool.id, accepted.has(i) ? { accept: true, enabled: false } : { accept: false }])),
  });
}

const ORIGIN: Record<FieldProvenance["origin"], string> = {
  caller: "Given on the command line", documented: "Stated in the docs", example: "Taken from a sample request",
  agent: "Claimed by an agent", inferred: "Inferred",
};
/** Where a value came from, as line numbers rather than quotations. */
export function source({ origin, evidence }: FieldProvenance): string {
  const places = evidence.map((e) => `${e.source}:${e.startLine}${e.endLine === e.startLine ? "" : `-${e.endLine}`}`);
  return `${ORIGIN[origin]}${places.length ? ` (${[...new Set(places)].join(", ")})` : ""}`;
}

const parameterText = (p: Parameter) =>
  `${p.name}, ${p.in}, ${p.required ? "required" : "optional"}, ${JSON.stringify(p.schema)}${p.description ? `, ${p.description}` : ""}`;
