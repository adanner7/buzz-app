// The token use of an agent's goose sessions, as goose records it on each of
// their replies. goose owns the sessions; nothing here writes them. What each
// session said is kept while the app runs, so a later read exports only the
// sessions goose updated since, and what settled is kept in the usage cache
// for the next time the app starts. A read lists only the sessions with a
// message since the last listing, in memory or kept with that cache, so it
// pages through goose's history about once a day, not on every read.
import {
  promptMessage,
  promptSections,
} from "../../features/agents/activity-transcript";
import type {
  SessionUsage,
  UsageObservation,
} from "../../features/agents/service";
import {
  type UsageCache,
  withRevision,
} from "../../features/agents/session-usage";
import { abortable } from "./sessions";
import {
  type GooseHistory,
  type GooseSessionRow,
  type Message,
  ownerOf,
} from "./transcript";

type Json = Record<string, unknown>;
const HARNESS = "goose";
/** How long after goose last updated a session it is exported again: goose
 * keeps the time to the second, so a message saved in the same second as an
 * export would leave the time unchanged. */
const SETTLE_MS = 2_000;
/** How far before the last listing a read lists again. goose dates a message
 * when it starts and saves it when it ends, so a long reply saved after a
 * listing can be dated before it; goose's own were seen up to 92 s late. */
const RELIST_MS = 30 * 60_000;
/** How long a listing lasts before a read lists the whole period again, so
 * a session goose changed in a way the listing by last message cannot show,
 * such as one forked with old messages, counts within a day. */
const RELIST_ALL_MS = 24 * 3_600_000;

const object = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** Where Buzz started the session, and what was asked, from its first
 * prompt's context and event. A watch's or timer's one-off session has no
 * channel. */
function buzzStart(messages: readonly Message[]) {
  const first = messages.find(
    (message) =>
      message.role === "user" && message.metadata?.userVisible !== false,
  );
  const sections = promptSections(
    (first?.content ?? []).map((block) => str(block.text)).join("\n"),
  );
  const field = (name: string) =>
    sections
      .find((section) => section.tag === "context")
      ?.body.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1]
      ?.trim();
  const channelId = field("Channel")?.match(/\(#([^)]+)\)$/)?.[1];
  if (
    !channelId &&
    field("Session scope") !== "community" &&
    field("Scope") !== "standalone"
  )
    return undefined;
  const root = field("Session scope") === "thread" && field("Thread root");
  const title = promptMessage(sections).text.split("\n", 1)[0]?.trim();
  return {
    ...(channelId ? { channelId } : {}),
    ...(root ? { root } : {}),
    ...(title ? { title } : {}),
  };
}

/** A session's model requests. goose counts a reply's cached prompt tokens in
 * its input, and prices the replies it can. */
export function sessionUsage(
  id: string,
  messages: readonly Message[],
): Omit<SessionUsage, "revision"> | undefined {
  const start = buzzStart(messages);
  const times = messages.map((message) => message.created * 1000);
  if (!start || !times.length) return undefined;
  const observations: UsageObservation[] = [];
  for (const message of messages) {
    const usage = object(message.metadata?.usage);
    if (message.role !== "assistant" || !usage) continue;
    const inference = object(message.metadata?.inference);
    const prompt = count(usage.inputTokens);
    const cacheRead = count(usage.cacheReadTokens);
    const cacheWrite = count(usage.cacheWriteTokens);
    const output = count(usage.outputTokens);
    const cost = usage.cost;
    observations.push({
      ...(message.id ? { requestId: message.id } : {}),
      at: message.created * 1000,
      model:
        str(inference?.requestedModel) ||
        str(inference?.resolvedModel) ||
        "goose",
      tokens: {
        // The uncached input is known only with both cache counts.
        ...(prompt !== undefined &&
        cacheRead !== undefined &&
        cacheWrite !== undefined
          ? { input: Math.max(0, prompt - cacheRead - cacheWrite) }
          : {}),
        ...(output !== undefined ? { output } : {}),
        ...(cacheRead !== undefined ? { cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      },
      ...(typeof cost === "number" && Number.isFinite(cost)
        ? { cost: { usd: cost, source: str(usage.costSource) || "goose" } }
        : {}),
    });
  }
  return {
    id,
    ...start,
    startedAt: Math.min(...times),
    lastAt: Math.max(...times),
    gaps: [],
    observations,
  };
}

/** One goose session as a read left it. */
type Read = Readonly<{
  /** When goose last updated it, as its listing said. */
  at: number;
  /** Whether that was long enough before the read that it is final. */
  settled: boolean;
  /** The agent its first prompt names. */
  owner?: string | undefined;
  session?: SessionUsage | undefined;
  /** Kept by a community none of whose agents owns it: when goose last
   * updated it, without its usage. */
  marker?: true | undefined;
}>;
/** One workspace's sessions as the app's earlier reads left them. */
type Workspace = {
  reads: Map<string, Read>;
  /** The usage caches already read into `reads`, one per community, with
   * the agents whose earlier-read sessions each has been given, and the
   * sessions it holds only as markers. */
  restored: WeakMap<
    UsageCache,
    {
      done: Promise<void>;
      earlier: readonly string[];
      given: Set<string>;
      markers: Set<string>;
    }
  >;
  /** Per community's cache, every agent that has read with it: the agents
   * whose sessions it keeps in full. */
  members: Map<UsageCache, Set<string>>;
  /** What `reads` holds of goose's listing: every session with a message
   * from `since` to `before` that goose listed, final. A read lists again
   * only from `before`, less `RELIST_MS`. */
  listed?: Listed | undefined;
  /** Per community's cache, the listing it holds every session of, saved
   * with them so a read after the next start lists only what is newer. */
  held: WeakMap<UsageCache, Listed>;
  /** Per community's cache, the sessions it holds, as `held` (`at`, and
   * whether in full), so a cache is given only what it lacks. */
  stored: WeakMap<UsageCache, Map<string, string>>;
  /** The caches that could not be read: what they hold is unknown, so
   * nothing is saved over it as a marker, and they keep no listing. */
  unread: WeakSet<UsageCache>;
  /** Changes when `reads` loses sessions its listing held, so a read under
   * way then does not take that listing over. */
  epoch: number;
  /** The read under way, from `since`, which every agent's read from then
   * or later shares meanwhile; it stops once all of them are cancelled. */
  reading?:
    | {
        done: Promise<void>;
        since: number;
        readers: number;
        stop: AbortController;
        /** The caches of the communities taking part in it, saved to. */
        targets: Set<UsageCache>;
      }
    | undefined;
};
type Saved = Pick<Read, "owner" | "session" | "marker">;
/** A listing a read left: the sessions in `folders` with a message from
 * `since` to `before`, as listed again since the whole period was at
 * `whole`. */
type Listed = Readonly<{
  folders: string;
  since: number;
  before: number;
  whole: number;
}>;
/** Per history, so a plugin that reloads starts over. */
const cache = new WeakMap<GooseHistory, Map<string, Workspace>>();

/** Brings `state` up to date with goose's listing of `workspaces` from
 * `from`: only the sessions new or updated since the last read are exported
 * again. Resolves to when the listing is final before: the read's start,
 * or the last message of a session goose may still be saving to. */
async function refresh(
  history: GooseHistory,
  workspaces: readonly string[],
  state: Workspace,
  from: number,
  signal: AbortSignal,
  save: (sessionId: string, read: Read) => void,
) {
  const startedAt = Date.now();
  const kept = (row: GooseSessionRow) => {
    const read = state.reads.get(row.sessionId);
    return read?.settled && read.at === row.at ? read : undefined;
  };
  const { rows, messages } = await history.workspace(
    workspaces,
    from,
    (row) => !kept(row),
    signal,
  );
  let before = startedAt;
  // Into what earlier reads found: sessions outside this read's range stay
  // for a wider one, and those listed before stay as they were.
  for (const row of rows) {
    const messagesRead = messages.get(row.sessionId);
    if (!messagesRead) continue;
    const session = sessionUsage(row.sessionId, messagesRead);
    const read: Read = {
      at: row.at,
      settled: row.at < startedAt - SETTLE_MS,
      owner: ownerOf(messagesRead),
      session: session && (await withRevision(session)),
    };
    state.reads.set(row.sessionId, read);
    if (read.settled) save(row.sessionId, read);
    else before = Math.min(before, row.lastAt);
  }
  return before;
}

/** The settled sessions the usage cache kept under `key`; a full one
 * replaces another community's marker no newer than it. Returns those it
 * kept as markers, whether it left out or dropped any session, which a
 * read must then list again, and the listing it kept with them, read in the
 * same load: a load that fails finds neither. */
async function restore(state: Workspace, key: string, usage: UsageCache) {
  const prefix = `${JSON.stringify(key)}/`;
  const markers = new Set<string>();
  let missing = false;
  const stored = storedIn(state, usage);
  const loaded = await usage.load<unknown>(HARNESS, JSON.stringify(key), {
    strict: true,
  });
  for (const [id, { stamp, value: kept }] of loaded) {
    if (!id.startsWith(prefix)) continue;
    const value = kept as Saved;
    const sessionId = id.slice(prefix.length);
    stored.set(sessionId, holding(stamp, !value.marker));
    if (value.marker) markers.add(sessionId);
    // A member's session is read, not passed over for a marker.
    const member = [...state.members.values()].some(
      (agents) => !!value.owner && agents.has(value.owner),
    );
    const known = state.reads.get(sessionId);
    if (value.marker && member) {
      missing ||= !known;
      continue;
    }
    const at = Number(stamp);
    // A marker newer than the full session drops, so the session is exported.
    if (known?.marker && !value.marker && at < known.at) {
      state.reads.delete(sessionId);
      forget(state);
    } else if (!known || (known.marker && !value.marker))
      state.reads.set(sessionId, { at, settled: true, ...value });
  }
  return { markers, missing, listed: loaded.get(listedKey(key))?.value };
}

/** Drops `state`'s listing, as `reads` no longer holds all of it: the next
 * read lists the whole period. */
function forget(state: Workspace) {
  state.listed = undefined;
  state.epoch += 1;
}

/** What a cache holds of a session: when goose updated it, and whether in
 * full or as a marker. */
const holding = (stamp: string, full: boolean) =>
  `${stamp}${full ? "" : "/marker"}`;
function storedIn(state: Workspace, usage: UsageCache) {
  const found = state.stored.get(usage) ?? new Map<string, string>();
  state.stored.set(usage, found);
  return found;
}

/** Where a community's cache keeps the listing it holds under `key`. */
const listedKey = (key: string) => `${JSON.stringify(key)}#listed`;
const isListed = (value: unknown): value is Listed =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Listed).folders === "string" &&
  Number.isFinite((value as Listed).since) &&
  Number.isFinite((value as Listed).before) &&
  Number.isFinite((value as Listed).whole);

/** The sessions kept under `key` in `history`. */
function workspaceOf(history: GooseHistory, key: string) {
  const workspaces = cache.get(history) ?? new Map<string, Workspace>();
  cache.set(history, workspaces);
  const state: Workspace = workspaces.get(key) ?? {
    reads: new Map(),
    restored: new WeakMap(),
    members: new Map(),
    held: new WeakMap(),
    stored: new WeakMap(),
    unread: new WeakSet(),
    epoch: 0,
  };
  workspaces.set(key, state);
  return state;
}
/** Counts `agent` among the members of `usage`'s community in `state`. */
function join(state: Workspace, usage: UsageCache | undefined, agent: string) {
  if (!usage) return;
  const members = state.members.get(usage) ?? new Set<string>();
  state.members.set(usage, members.add(agent));
}

/** The agent's goose sessions used since `since`, in `workspace` and in the
 * `folders` its conversations were given. Every agent shares the workspace's
 * listing; an agent with folders also reads its own, of those folders only,
 * so a workspace's sessions are exported once however many agents have
 * folders. */
export async function readUsage(
  history: GooseHistory,
  agent: string,
  workspace: string,
  since: number,
  signal: AbortSignal,
  folders: readonly string[] = [],
  usage?: UsageCache,
): Promise<SessionUsage[]> {
  signal.throwIfAborted();
  // A member before any wait, so a read already under way keeps its sessions.
  join(workspaceOf(history, workspace), usage, agent);
  const read = (key: string, paths: readonly string[]) =>
    listing(history, key, paths, since, signal, agent, usage);
  // A folder that is the workspace itself is in the shared listing already.
  const own = await abortable(history.elsewhere(workspace, folders), signal);
  const states = await Promise.all([
    read(workspace, [workspace]),
    ...(own.length ? [read(JSON.stringify([workspace, agent]), own)] : []),
  ]);
  // By id: a session the two listings both name is one.
  const sessions = new Map<string, SessionUsage>();
  for (const state of states)
    for (const { owner, session } of state.reads.values())
      if (owner === agent && session && session.lastAt >= since)
        sessions.set(session.id, session);
  return [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** The listing kept under `key`, of goose's sessions in `paths`, once the read
 * under way, or a new one, brings it up to date. */
async function listing(
  history: GooseHistory,
  key: string,
  paths: readonly string[],
  since: number,
  signal: AbortSignal,
  agent: string,
  usage?: UsageCache,
): Promise<Workspace> {
  const current = workspaceOf(history, key);
  join(current, usage, agent);
  // Another agent's session is kept as a marker, so it isn't exported again
  // unchanged, with none of its usage.
  const save = (
    target: UsageCache,
    sessionId: string,
    read: Read,
    member = true,
  ) => {
    storedIn(current, target).set(sessionId, holding(String(read.at), member));
    target.save(
      HARNESS,
      `${JSON.stringify(key)}/${sessionId}`,
      String(read.at),
      (member
        ? { owner: read.owner, session: read.session }
        : { owner: read.owner, marker: true }) satisfies Saved,
    );
  };
  if (usage) {
    let restored = current.restored.get(usage);
    if (!restored) {
      // Sessions an earlier read found before this cache joined, which it
      // lacks; what it restores is in it already. A cache made after a
      // purge takes none, so what was cleared stays cleared.
      const earlier = usage.purged ? [] : [...current.reads.keys()];
      const markers = new Set<string>();
      // A listing the cache saved holds for memory only when memory held
      // nothing before it: then the cache's sessions are all memory has.
      const fresh = !current.reads.size && !current.listed;
      const epoch = current.epoch;
      restored = {
        earlier,
        given: new Set(),
        markers,
        done: restore(current, key, usage).then(
          (found) => {
            for (const id of found.markers) markers.add(id);
            const { listed } = found;
            if (
              fresh &&
              !found.missing &&
              isListed(listed) &&
              !current.listed &&
              current.epoch === epoch
            ) {
              current.listed = listed;
              current.held.set(usage, listed);
            }
          },
          () => {
            current.unread.add(usage);
          },
        ),
      };
      current.restored.set(usage, restored);
    }
    await abortable(restored.done, signal);
  }
  // This agent's sessions kept only as markers are read; a read already
  // under way passed them over, so one after it reads them.
  let dropped = false;
  for (const [sessionId, read] of current.reads)
    if (read.marker && read.owner === agent) {
      current.reads.delete(sessionId);
      dropped = true;
    }
  if (dropped) forget(current);
  if (dropped && current.reading)
    await abortable(
      current.reading.done.catch(() => {}),
      signal,
    );
  const restored = usage && current.restored.get(usage);
  if (usage && restored) {
    // What memory holds in full of this agent's that its cache lacks.
    const given = !restored.given.has(agent);
    restored.given.add(agent);
    for (const sessionId of [
      ...(given ? restored.earlier : []),
      ...restored.markers,
    ]) {
      const read = current.reads.get(sessionId);
      if (read?.settled && !read.marker && read.owner === agent) {
        save(usage, sessionId, read);
        restored.markers.delete(sessionId);
      }
    }
  }
  let reading = current.reading;
  // One stopped because every agent waiting on it was cancelled is ending; a
  // read that starts meanwhile, as when the page opens again, starts anew, as
  // does one from earlier than the read under way.
  if (!reading || reading.stop.signal.aborted || reading.since > since) {
    const stop = new AbortController();
    const targets = new Set<UsageCache>();
    const member = (target: UsageCache, read: Read) =>
      !!read.owner && !!current.members.get(target)?.has(read.owner);
    const saveSettled = (sessionId: string, read: Read) => {
      for (const target of targets) {
        const full = member(target, read);
        if (!full && current.unread.has(target)) continue;
        save(target, sessionId, read, full);
      }
    };
    // Lists only what is new since the last listing, when it covers the
    // period and the same folders and lists the whole period daily; else
    // the whole period.
    const startedAt = Date.now();
    const folders = JSON.stringify([...paths].sort());
    const prior =
      current.listed &&
      current.listed.since <= since &&
      current.listed.folders === folders &&
      startedAt - current.listed.whole < RELIST_ALL_MS
        ? current.listed
        : undefined;
    const from = prior ? Math.max(since, prior.before - RELIST_MS) : since;
    const epoch = current.epoch;
    const last = current.listed;
    // Gives `target` every settled session memory holds that it lacks, so
    // it holds all of the listing; false when it cannot. A cache made after
    // a purge takes none, so what was cleared stays cleared.
    const fill = (target: UsageCache) => {
      if (target.purged || current.unread.has(target)) return false;
      const stored = storedIn(current, target);
      let whole = true;
      for (const [sessionId, read] of current.reads) {
        if (!read.settled) continue;
        const full = member(target, read);
        // A member's marker is read again, not saved as its session.
        if (read.marker && full) {
          whole = false;
          continue;
        }
        const held = stored.get(sessionId);
        const at = String(read.at);
        // A full entry at the same stamp holds more than a marker would.
        if (held === holding(at, full) || held === holding(at, true)) continue;
        // An older full entry is kept for its agent's own read to replace,
        // not lost to a marker; until then the cache lacks the session.
        if (!full && held !== undefined && !held.endsWith("/marker")) {
          whole = false;
          continue;
        }
        save(target, sessionId, read, full);
      }
      return whole;
    };
    const started: NonNullable<Workspace["reading"]> = {
      readers: 0,
      since,
      stop,
      targets,
      done: refresh(history, paths, current, from, stop.signal, saveSettled)
        .then((before) => {
          // Memory lost sessions since: the listing no longer holds.
          if (current.epoch !== epoch) return;
          const mine: Listed = {
            folders,
            since: prior?.since ?? since,
            before,
            whole: prior?.whole ?? startedAt,
          };
          // Another read of the same folders listed meanwhile: memory holds
          // both, so it holds the wider period, to the earlier of their ends
          // (each holds back for sessions goose was still saving to).
          const other = current.listed;
          const listed: Listed =
            other && other !== last && other.folders === folders
              ? {
                  folders,
                  since: Math.min(other.since, mine.since),
                  before: Math.min(other.before, mine.before),
                  // The side that reaches back further was listed whole
                  // then; the other covers less of the period.
                  whole:
                    other.since === mine.since
                      ? Math.max(other.whole, mine.whole)
                      : (other.since < mine.since ? other : mine).whole,
                }
              : mine;
          current.listed = listed;
          // Each cache saved what this read found; one that held the last
          // listing holds this one unless another read's was merged in, and
          // any other is given what it lacks.
          for (const target of targets) {
            const holds =
              listed === mine && !!prior && current.held.get(target) === prior;
            if (!holds && !fill(target)) continue;
            current.held.set(target, listed);
            target.save(HARNESS, listedKey(key), String(before), listed, {
              afterSaved: true,
            });
          }
        })
        .finally(() => {
          if (current.reading === started) current.reading = undefined;
        }),
    };
    current.reading = reading = started;
  }
  const shared = reading;
  if (usage) shared.targets.add(usage);
  shared.readers += 1;
  const leave = () => {
    shared.readers -= 1;
    if (!shared.readers) shared.stop.abort(signal.reason);
  };
  signal.addEventListener("abort", leave, { once: true });
  try {
    await abortable(shared.done, signal);
  } finally {
    if (!signal.aborted) {
      signal.removeEventListener("abort", leave);
      shared.readers -= 1;
    }
  }
  return current;
}
