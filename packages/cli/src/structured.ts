import { parseDocument } from "yaml";

/** The message completes "<file> ...". It gives a position only, because parsers quote the input. */
export class InvalidSyntax extends Error {}

const isYaml = (path: string) => /\.ya?ml$/i.test(path);

/** Parses JSON, or YAML when the file name says so. Shared with the diff action, so both accept the same files. */
export function parseText(text: string, path: string): unknown {
  if (!isYaml(path)) {
    try {
      return JSON.parse(text);
    } catch {
      throw new InvalidSyntax("is not valid JSON");
    }
  }
  try {
    const document = parseDocument(text, { logLevel: "silent" });
    const failure = document.errors[0];
    if (failure) {
      const line = failure.linePos?.[0].line;
      throw new InvalidSyntax(`is not valid YAML${line ? ` (line ${line})` : ""}`);
    }
    // The round trip rejects cycles and leaves plain JSON values only.
    return JSON.parse(JSON.stringify(document.toJS({ maxAliasCount: 100 })) ?? "null");
  } catch (error) {
    throw error instanceof InvalidSyntax ? error : new InvalidSyntax("is not valid YAML");
  }
}
