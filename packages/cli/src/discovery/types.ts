import type { Effect, Parameter, Tool } from "../../../core/src/types";

export type Framework = "nextjs" | "fastapi" | "express";

/** Where a fact was read. `what` is written by Vayro and never quotes the source. */
export type Evidence = { file: string; line: number; what: string };

/**
 * blocks: the route cannot be put in a draft.
 * review: it can be drafted, but only enabled once the owner supplies its parameters.
 * note: worth reading, does not stop anything.
 */
export type Severity = "blocks" | "review" | "note";
export type Ambiguity = { code: string; severity: Severity; message: string; evidence: Evidence[] };

export type Route = {
  /** Stable while the app, method and path stay the same. */
  id: string;
  framework: Framework;
  /** Routes from different apps have different base URLs and cannot share a draft. */
  app: string;
  method: Tool["method"];
  path: string;
  name: string;
  description?: string;
  parameters: Parameter[];
  effect: Effect;
  evidence: Evidence[];
  ambiguities: Ambiguity[];
  draftable: boolean;
};

export type AppSummary = { id: string; framework: Framework; routes: number; evidence: Evidence[] };
/** Something that looks like authentication. A prompt for the owner, never a choice made for them. */
export type AuthHint = Evidence & { header?: string };
export type Skipped = { path: string; reason: "symlink" | "ignored" | "generated" | "sensitive_name" | "too_large" | "unreadable" };

export type Discovery = {
  apps: AppSummary[];
  routes: Route[];
  /** Problems that belong to a file or the scan, such as a router Vayro could not trace. */
  warnings: Ambiguity[];
  authHints: AuthHint[];
  /** False when a limit was reached or a file could not be read or parsed. */
  complete: boolean;
  filesScanned: number;
  skipped: Skipped[];
};

export type RawRoute = Omit<Route, "id" | "name" | "effect" | "draftable"> & { name?: string };
export type Found = { apps: Omit<AppSummary, "routes">[]; routes: RawRoute[]; warnings: Ambiguity[]; authHints: AuthHint[] };
export const newFound = (): Found => ({ apps: [], routes: [], warnings: [], authHints: [] });

export const issue = (code: string, severity: Severity, message: string, ...evidence: Evidence[]): Ambiguity =>
  ({ code, severity, message, evidence });
