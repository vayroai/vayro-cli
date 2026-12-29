import type { ActivityEvent } from "./api";
import { authorised, linkFields, requireAccess, requireLink, type Context } from "./context";
import { CliError, EXIT, type Outcome } from "./types";

/** The most releases the API lists. */
const RELEASE_LIMIT = 100;

/** How a version went live. The API says whether a CLI grant or a signed-in owner did it, not which one. */
export type Change = Pick<ActivityEvent, "actor" | "diff"> & { at: string };
export type Release = { version: number; revision: number; live: boolean; published: Change | null; restored: Change | null };

export async function releases(context: Context): Promise<Outcome> {
  const link = requireLink(context);
  const access = requireAccess(context, link);
  const { api } = context;
  const read = <T>(call: () => Promise<T>) => authorised(context, link, access, call);

  const listed = await read(() => api.releases(link.projectId, access.token));
  const [live, events] = await Promise.all([
    read(() => api.latest(link.projectId, access.token)).catch((error) => {
      if (error instanceof CliError && error.status === 404) return null;
      throw error;
    }),
    // Who published and what changed come from activity. The list is still useful without them.
    read(() => api.activity(link.projectId, access.token)).catch((error) => {
      if (error instanceof CliError && error.exit !== EXIT.grant && error.code !== "cancelled") return null;
      throw error;
    }),
  ]);
  // After a rollback, the live version can be older than everything the API lists.
  const all = live && !listed.some(({ version }) => version === live.version) ? [...listed, live] : listed;
  all.sort((a, b) => b.version - a.version);

  // The release list carries its own history. Activity is the fallback for a server that
  // does not send it, and it is a short window, so older releases can be missing there.
  const change = (type: string, version: number): Change | null => {
    const event = events?.find((item) => item.type === type && item.version === version);
    return event ? { at: event.createdAt, actor: event.actor, diff: event.diff } : null;
  };
  const history = all.map(({ version, revision, published, restored }): Release => ({
    version, revision, live: version === live?.version,
    published: published ?? change("release.published", version),
    restored: restored ?? change("release.rolled_back", version),
  }));
  const warnings = [];
  if (listed.length >= RELEASE_LIMIT) warnings.push(`Vayro lists the newest ${RELEASE_LIMIT} releases. Older ones may exist.`);
  if (history.some(({ published }) => !published)) {
    warnings.push(events
      ? "Vayro returns recent activity only, so who published some releases and what changed are missing."
      : "Project activity could not be read, so who published some releases and what changed are missing.");
  }
  return {
    ok: true, state: "releases_listed", ...linkFields(link), warnings, data: { releases: history },
    ...(live ? { revision: live.revision, endpoint: live.endpoint } : {}),
  };
}

export async function activity(context: Context): Promise<Outcome> {
  const link = requireLink(context);
  const access = requireAccess(context, link);
  const events = await authorised(context, link, access, () => context.api.activity(link.projectId, access.token));
  return { ok: true, state: "activity_listed", ...linkFields(link), data: { events } };
}
