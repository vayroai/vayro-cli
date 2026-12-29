import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cliRunner } from "./cli";
import { rpcError, Server } from "./server";

declare const __MANAGEMENT_VERSION__: string;

const MAX_LINE_BYTES = 1024 * 1024;
const USAGE = `Usage: vayro-management-mcp --project-dir <path> [--file vayro.json]

Read-only MCP server over stdio for one local Vayro project.

  --project-dir <path>   Directory that holds the config file
  --file <name>          Config file in that directory (default: vayro.json)
  --version              Show the version
`;

function settings(): { directory: string; file: string } {
  const { values } = parseArgs({
    options: { "project-dir": { type: "string" }, file: { type: "string" }, version: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help || values.version) {
    process.stdout.write(values.help ? USAGE : `${__MANAGEMENT_VERSION__}\n`);
    process.exit(0);
  }
  if (!values["project-dir"]) throw new Error("--project-dir is required.");
  // The person starting the server chooses the project. No tool argument can point elsewhere.
  const directory = realpathSync(values["project-dir"]);
  if (!statSync(directory).isDirectory()) throw new Error("--project-dir must be a directory.");
  const file = values.file ?? "vayro.json";
  if (!file || file === "." || file === ".." || /[\\/]/.test(file) || file !== basename(file)) {
    throw new Error("--file must be a file name inside the project directory.");
  }
  return { directory, file };
}

let config;
try {
  config = settings();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "Invalid options."}\n\n${USAGE}`);
  process.exit(2);
}

const script = join(dirname(fileURLToPath(import.meta.url)), "vayro-cli.js");
const server = new Server(cliRunner({ ...config, script, env: process.env }), __MANAGEMENT_VERSION__);
const send = (message: unknown) => void process.stdout.write(`${JSON.stringify(message)}\n`);
function stop(code: number): void {
  server.close();
  process.exitCode = code;
  process.stdin.destroy();
}

process.once("SIGINT", () => stop(0));
process.once("SIGTERM", () => stop(0));
process.stdout.on("error", () => stop(0));

let pending: Buffer = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  pending = Buffer.concat([pending, chunk]);
  for (let end = pending.indexOf(10); end >= 0; end = pending.indexOf(10)) {
    const line = pending.subarray(0, end).toString("utf8").trim();
    pending = pending.subarray(end + 1);
    if (line) void server.receive(line).then((answer) => answer && send(answer));
  }
  if (pending.length > MAX_LINE_BYTES) {
    send(rpcError(null, -32600, "Message is too large"));
    stop(1);
  }
});
process.stdin.on("end", () => stop(0));
