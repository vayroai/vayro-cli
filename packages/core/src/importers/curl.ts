import type { Validation } from "../types";
import {
  addSecret,
  buildDraft,
  finish,
  hasMarkerChars,
  marker,
  newContext,
  Unsupported,
  type RequestInput,
} from "./request";

const MAX_INPUT = 200_000;
const ANSI_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"' };

/**
 * Split one command into words using POSIX quoting. Nothing is expanded:
 * variables become markers and every other shell feature is refused.
 */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let word: string | undefined;
  let i = 0;
  const add = (text: string) => (word = (word ?? "") + text);
  const variable = () => {
    const match = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/.exec(input.slice(i, i + 200));
    if (match) {
      add(marker(match[1] ?? match[2]));
      i += match[0].length;
    } else if (/^\$[({[\d@*#?!$-]/.test(input.slice(i, i + 2))) {
      throw new Unsupported("Shell substitutions are not supported. Replace them with a literal value.");
    } else {
      add("$");
      i++;
    }
  };

  while (i < input.length) {
    const char = input[i];
    if (char === "\\") {
      const newline = /^\\\r?\n/.exec(input.slice(i, i + 3));
      if (newline) i += newline[0].length;
      else {
        if (i + 1 >= input.length) throw new Unsupported("The command ends with an unfinished escape.");
        add(input[i + 1]);
        i += 2;
      }
    } else if (char === "'") {
      const end = input.indexOf("'", i + 1);
      if (end === -1) throw new Unsupported("The command has an unclosed quote.");
      add(input.slice(i + 1, end));
      i = end + 1;
    } else if (char === "$" && input[i + 1] === "'") {
      add("");
      i += 2;
      while (input[i] !== "'") {
        if (i >= input.length) throw new Unsupported("The command has an unclosed quote.");
        if (input[i] !== "\\") {
          add(input[i++]);
          continue;
        }
        const code = /^\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/.exec(input.slice(i, i + 6));
        const simple = ANSI_ESCAPES[input[i + 1]];
        if (code?.[2] && parseInt(code[2], 16) > 0x7f) throw new Unsupported("The command uses an unsupported escape.");
        if (code) add(String.fromCharCode(parseInt(code[1] ?? code[2], 16)));
        else if (simple !== undefined) add(simple);
        else throw new Unsupported("The command uses an unsupported escape.");
        i += code ? code[0].length : 2;
      }
      i++;
    } else if (char === '"') {
      add("");
      i++;
      while (input[i] !== '"') {
        if (i >= input.length) throw new Unsupported("The command has an unclosed quote.");
        if (input[i] === "`") throw new Unsupported("Shell substitutions are not supported. Replace them with a literal value.");
        if (input[i] === "$") variable();
        else if (input[i] === "\\" && /["\\$`\n]/.test(input[i + 1] ?? "")) {
          if (input[i + 1] !== "\n") add(input[i + 1]);
          i += 2;
        } else add(input[i++]);
      }
      i++;
    } else if (char === "$") {
      variable();
    } else if (/[ \t]/.test(char)) {
      if (word !== undefined) tokens.push(word);
      word = undefined;
      i++;
    } else if (/[\r\n;|&<>()`^]/.test(char) || (char === "#" && word === undefined)) {
      throw new Unsupported("Paste one cURL command in Bash format. Quote the URL, and remove pipes, redirects, comments and other commands.");
    } else {
      add(char);
      i++;
    }
  }
  if (word !== undefined) tokens.push(word);
  return tokens;
}

const VALUE_FLAGS: Record<string, string> = {
  "-X": "--request", "-H": "--header", "-d": "--data", "-u": "--user", "-b": "--cookie",
  "-A": "--user-agent", "-e": "--referer", "-m": "--max-time", "-o": "--output", "-w": "--write-out",
};
const VALUE_NAMES = new Set([
  ...Object.values(VALUE_FLAGS),
  "--data-raw", "--data-ascii", "--data-binary", "--data-urlencode", "--json", "--url", "--url-query",
  "--oauth2-bearer", "--connect-timeout", "--retry", "--retry-delay", "--retry-max-time",
]);
const SWITCHES: Record<string, string> = {
  "-G": "--get", "-k": "--insecure", "-s": "--silent", "-S": "--show-error", "-v": "--verbose",
  "-i": "--include", "-f": "--fail", "-L": "--location", "-g": "--globoff", "-N": "--no-buffer",
  "-4": "--ipv4", "-6": "--ipv6", "-#": "--progress-bar",
};
const SWITCH_NAMES = new Set([
  ...Object.values(SWITCHES),
  "--compressed", "--fail-with-body", "--http1.1", "--http2", "--http3", "--basic", "--no-progress-meter", "--tlsv1.2", "--tlsv1.3",
]);
const REFUSED: Record<string, string> = {
  "-F": "Multipart uploads", "--form": "Multipart uploads", "--form-string": "Multipart uploads",
  "-T": "File uploads", "--upload-file": "File uploads",
  "-K": "cURL config files", "--config": "cURL config files", "-n": "Netrc credentials", "--netrc": "Netrc credentials",
  "-x": "Proxies", "--proxy": "Proxies", "-I": "HEAD requests", "--head": "HEAD requests",
  "-E": "Client certificates", "--cert": "Client certificates", "--key": "Client certificates",
  "--digest": "Digest authentication", "--ntlm": "NTLM authentication", "--aws-sigv4": "Signed requests",
  "--location-trusted": "Sending credentials across redirects", "--resolve": "Host overrides", "--connect-to": "Host overrides",
  "--next": "Multiple requests", "-:": "Multiple requests",
};

function refuse(flag: string): never {
  const reason = Object.hasOwn(REFUSED, flag) ? REFUSED[flag] : undefined;
  throw new Unsupported(reason ? `Not supported: ${reason.toLowerCase()} (${flag}).` : "The command uses an unsupported option.");
}

type Option = { name: string; value: string };

function parseOptions(tokens: string[]): Option[] {
  const options: Option[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const next = () => {
      if (i + 1 >= tokens.length) throw new Unsupported("An option is missing its value.");
      return tokens[++i];
    };
    if (token.startsWith("--") && token.length > 2) {
      if (VALUE_NAMES.has(token)) options.push({ name: token, value: next() });
      else if (SWITCH_NAMES.has(token)) options.push({ name: token, value: "" });
      else refuse(token);
    } else if (token.startsWith("-") && token !== "--") {
      if (token === "-") refuse(token);
      for (let at = 1; at < token.length; at++) {
        const flag = `-${token[at]}`;
        if (Object.hasOwn(VALUE_FLAGS, flag)) {
          options.push({ name: VALUE_FLAGS[flag], value: token.slice(at + 1) || next() });
          break;
        }
        if (!Object.hasOwn(SWITCHES, flag)) refuse(flag);
        options.push({ name: SWITCHES[flag], value: "" });
      }
    } else if (token === "--") {
      throw new Unsupported("The command uses an unsupported option.");
    } else {
      options.push({ name: "--url", value: token });
    }
  }
  return options;
}

function noFile(value: string): string {
  if (value.startsWith("@")) throw new Unsupported("Reading request data from a file is not supported. Paste the JSON inline.");
  return value;
}

function urlEncoded(value: string): string {
  const at = value.search(/[=@]/);
  if (at !== -1 && value[at] === "@") noFile("@");
  const name = at === -1 ? "" : value.slice(0, at);
  const content = encodeURIComponent(value.slice(at + 1));
  return name ? `${name}=${content}` : content;
}

function parseCommand(input: string): { request: RequestInput; secrets: string[] } {
  if (typeof input !== "string" || !input.trim()) throw new Unsupported("Paste a cURL command.");
  if (input.length > MAX_INPUT) throw new Unsupported("The command is too large.");
  if (hasMarkerChars(input) || input.includes("\0")) throw new Unsupported("The command contains unsupported characters.");
  const tokens = tokenize(input.trim().replace(/^\$[ \t]+/, "")).map((token) =>
    token.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, name: string) => marker(name)),
  );
  if (tokens[0] !== "curl") throw new Unsupported("The command must start with curl.");

  const request: RequestInput = { at: "curl", method: "", url: "", headers: [], credentials: [], warnings: [] };
  const secrets: string[] = [];
  const urls: string[] = [];
  const data: string[] = [];
  const query: string[] = [];
  let json = "";
  let hasJson = false;
  let get = false;
  let globoff = false;
  for (const { name, value } of parseOptions(tokens.slice(1))) {
    switch (name) {
      case "--url": urls.push(value); break;
      case "--request":
        if (request.method && request.method !== value) throw new Unsupported("The command sets more than one method.");
        request.method = value;
        break;
      case "--header": {
        noFile(value);
        const at = value.indexOf(":");
        // "Name:" removes a default header and "Name;" sends an empty one.
        if (at === -1 && !value.endsWith(";")) throw new Unsupported("A header is not in Name: value form.");
        if (at !== -1 && value.slice(at + 1).trim()) {
          request.headers.push({ name: value.slice(0, at).trim(), value: value.slice(at + 1) });
        }
        break;
      }
      case "--data": case "--data-ascii": case "--data-binary": data.push(noFile(value)); break;
      case "--data-raw": data.push(value); break;
      case "--data-urlencode": data.push(urlEncoded(value)); break;
      case "--json": json += noFile(value); hasJson = true; break;
      case "--url-query":
        if (value.startsWith("+")) query.push(value.slice(1));
        else query.push(urlEncoded(value));
        break;
      case "--get": get = true; break;
      case "--globoff": globoff = true; break;
      case "--user": {
        const at = value.indexOf(":");
        secrets.push(value, at === -1 ? "" : value.slice(at + 1));
        request.credentials.push({ header: "Authorization", scheme: "Basic", value });
        break;
      }
      case "--oauth2-bearer": request.credentials.push({ header: "Authorization", scheme: "Bearer", value }); break;
      case "--cookie":
        if (!value.includes("=")) throw new Unsupported("Reading cookies from a file is not supported.");
        request.headers.push({ name: "Cookie", value });
        break;
      case "--insecure": request.warnings.push("The --insecure option was removed. TLS certificates are always verified."); break;
    }
  }

  if (urls.length !== 1) throw new Unsupported(urls.length ? "Import one URL at a time. Check that the URL and headers are quoted." : "The command has no URL.");
  const url = urls[0].split("#")[0];
  if (!globoff && (/\{[^{}]*(,|\.\.)[^{}]*\}/.test(url) || /\[\w+-\w+(:\d+)?\]/.test(url))) {
    throw new Unsupported("URL ranges and lists expand to several requests and are not supported.");
  }
  if (hasJson && data.length) throw new Unsupported("The command mixes --json with other data options.");
  if (get) {
    if (hasJson) throw new Unsupported("A GET request with a body is not supported.");
    query.push(...data);
  } else if (hasJson || data.length) {
    request.body = hasJson ? json : data.join("&");
    if (hasJson && !request.headers.some((h) => h.name.toLowerCase() === "content-type")) {
      request.headers.push({ name: "Content-Type", value: "application/json" });
    }
  }
  request.method ||= request.body === undefined ? "GET" : "POST";
  request.url = query.length ? `${url}${url.includes("?") ? "&" : "?"}${query.join("&")}` : url;
  return { request, secrets };
}

/** Convert one pasted cURL command. The command is parsed as text and never run. */
export function importCurl(input: string): Validation {
  const context = newContext();
  try {
    const { request, secrets } = parseCommand(input);
    secrets.forEach((secret) => addSecret(context, secret));
    return finish([buildDraft(request, context)], undefined, [], context);
  } catch (error) {
    if (error instanceof Unsupported) return { ok: false, errors: [{ path: error.path ?? "curl", message: error.message }] };
    throw error;
  }
}
