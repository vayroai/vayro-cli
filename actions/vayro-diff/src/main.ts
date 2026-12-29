import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ActionError, Repository } from "./git";
import { report } from "./report";

const { env } = process;
const required = (name: string) => env[name] || (() => { throw new ActionError(`${name} is not set. Run this as a GitHub Action.`); })();

function configPath(): string {
  const path = env.INPUT_CONFIG || "vayro.json";
  if (!/\.(?:json|ya?ml)$/i.test(path)) throw new ActionError("The config input must be a .json, .yaml or .yml file.");
  if (/[\p{C}\\]/u.test(path) || path.split("/").some((part) => ["", ".", ".."].includes(part))) {
    throw new ActionError("The config input must be a plain path from the repository root, such as api/vayro.json.");
  }
  return path;
}

function run(): boolean {
  // pull_request_target and workflow_run carry secrets and a write token next to untrusted changes.
  if (env.GITHUB_EVENT_NAME !== "pull_request") throw new ActionError("Use this action only with the pull_request event.");
  const workspace = realpathSync(required("GITHUB_WORKSPACE"));
  const fromWorkspace = relative(workspace, realpathSync(fileURLToPath(import.meta.url)));
  if (!fromWorkspace.startsWith("..") && !isAbsolute(fromWorkspace)) {
    throw new ActionError("This action was loaded from the checked-out pull request, which could change it. Reference it by repository and commit SHA.");
  }
  const path = configPath();
  const event = JSON.parse(readFileSync(required("GITHUB_EVENT_PATH"), "utf8"));
  const repository = new Repository(workspace);
  const { base, merged } = repository.mergeCommit(required("GITHUB_SHA"), String(event?.pull_request?.head?.sha));
  const result = report(repository.read(base, path), repository.read(merged, path), path);

  appendFileSync(required("GITHUB_STEP_SUMMARY"), result.markdown);
  appendFileSync(required("GITHUB_OUTPUT"), `changed=${result.changed}\nrequires-approval=${result.requiresApproval}\n`);
  // Only fixed text and counts reach the log, where a line from the pull request could act as a workflow command.
  const level = !result.ok ? "error" : result.requiresApproval ? "warning" : "notice";
  process.stdout.write(`::${level} title=Vayro config::${result.notice} See the job summary.\n`);
  return result.ok;
}

try {
  if (!run()) process.exitCode = 1;
} catch (error) {
  const message = error instanceof ActionError ? error.message : "Could not compare the Vayro config.";
  process.stdout.write(`::error title=Vayro config::${message}\n`);
  process.exitCode = 1;
}
