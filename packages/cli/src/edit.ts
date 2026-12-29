import { statSync } from "node:fs";
import { parseDocument } from "yaml";
import { accept, loadConfig, parseStructured, type Loaded } from "./config";
import type { Context } from "./context";
import { readUnlinked, writeAtomic } from "./files";
import { isObject } from "./safe";
import { CliError, EXIT } from "./types";

export type Edit = { path: (string | number)[]; value: unknown };

/** The indent a JSON file already uses, so that an edit changes only the lines it has to. */
export const indentOf = (text: string): string | number => /^[{[]\r?\n([ \t]+)/.exec(text)?.[1] ?? 2;

/**
 * Changes a few values in the config file and keeps the rest as the person wrote it. The result is
 * validated before anything is saved.
 */
export async function editConfig(context: Context, edits: Edit[]): Promise<Loaded> {
  const { file, io: { core } } = context;
  const text = readUnlinked(file);
  let next: string;
  try {
    if (/\.ya?ml$/i.test(file)) {
      const document = parseDocument(text, { logLevel: "silent" });
      for (const { path, value } of edits) document.setIn(path, value);
      next = document.toString();
    } else {
      const input = JSON.parse(text);
      for (const { path, value } of edits) {
        const last = path.at(-1)!;
        path.slice(0, -1).reduce((node, key) => node[key], input)[last] = value;
      }
      next = `${JSON.stringify(input, null, indentOf(text))}\n`;
    }
  } catch {
    throw new CliError("config_not_edited", `${file} could not be changed safely. Edit it by hand.`, EXIT.invalid);
  }
  await accept(core, core.validateConfig(parseStructured(next, file)), "The change");
  writeAtomic(file, next, statSync(file).mode & 0o777);
  return loadConfig(core, file);
}

/** Tools by ID, in the order the file has them. */
export function rawTools(context: Context): Map<unknown, number> {
  const input = parseStructured(readUnlinked(context.file), context.file);
  const tools = isObject(input) && Array.isArray(input.tools) ? input.tools : [];
  return new Map(tools.map((tool, index) => [isObject(tool) ? tool.id : undefined, index]));
}
