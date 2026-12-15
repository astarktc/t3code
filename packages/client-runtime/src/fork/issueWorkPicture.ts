/**
 * The whole work picture of a tracker listing (QM-564), read to the end and folded into one
 * deduplicated set with its coverage, so a dashboard can tell "none" from "not read". Pure: the
 * caller sends each request `nextIssueWorkRequest` hands it and folds the answers, on any runtime.
 */
import type {
  IssueListCursors,
  IssueListEntry,
  IssueListInput,
  IssueListProjectError,
  IssueListResult,
  IssueTrackerSummary,
} from "@t3tools/contracts/issue";

/** One answer of a reading and the cursors it was asked to carry on from (null: the first). */
export interface IssueWorkPage {
  readonly asked: IssueListCursors | null;
  readonly answer: IssueListResult;
}

export interface IssueWorkOptions {
  /** The scopes the listing names, as its `scopes`: absent ones count as not read. */
  readonly scopes?: ReadonlyArray<string>;
  /** Answers after which the reading stops; unread pages then stay pending. No cap by default. */
  readonly maxPages?: number;
}

export interface IssueWorkCoverage {
  /** Every scope read to its end, with no error, stall, missing scope or unusable tracker. */
  readonly complete: boolean;
  readonly errors: ReadonlyArray<IssueListProjectError>;
  /** Trackers that could not be read, of the hosts this reading covers. */
  readonly unconfiguredTrackers: ReadonlyArray<IssueTrackerSummary>;
  /** Cursor keys (`"<host> <scope>"`) still holding unread pages. */
  readonly pendingScopes: ReadonlyArray<string>;
  /** Cursor keys whose continuation failed: the server handed the same cursor back. */
  readonly stalledScopes: ReadonlyArray<string>;
  /** Named scopes the listing does not read (no binding reads them). */
  readonly missingScopes: ReadonlyArray<string>;
}

export interface IssueWorkPicture {
  /** One entry per issue, in the order first read. */
  readonly items: ReadonlyArray<IssueListEntry>;
  readonly coverage: IssueWorkCoverage;
  /** By tracker, host and `itemId`, for parents. */
  readonly byItemId: ReadonlyMap<string, IssueListEntry>;
}

export type IssueParentResolution =
  /** The issue has no parent. */
  | { readonly kind: "none" }
  /** The parent is in the picture, open or closed: read its state there. */
  | { readonly kind: "listed"; readonly entry: IssueListEntry }
  /** A complete reading does not hold it: archived, deleted, or in a scope not read. */
  | { readonly kind: "outside"; readonly itemId: string; readonly key: string | null }
  /** The parent was not reported, or the reading is incomplete. */
  | { readonly kind: "unknown"; readonly itemId?: string; readonly key?: string | null };

const itemKey = (entry: Pick<IssueListEntry, "tracker" | "host">, itemId: string) =>
  `${entry.tracker}\u0000${entry.host.toLowerCase()}\u0000${itemId}`;

/** Stable identity: the tracker's own id where it reports one, else the key in its scope. */
function issueWorkIdentity(entry: IssueListEntry): string {
  return entry.itemId !== undefined
    ? itemKey(entry, entry.itemId)
    : `${entry.tracker}\u0000${entry.host.toLowerCase()}\u0000${entry.scope.toLowerCase()}\u0000${entry.key}`;
}

/**
 * Where each scope stands, whatever order the answers are in: a cursor some answer handed out is
 * pending until an answer asked for it carried on; one an answer handed straight back stalled.
 */
function chainOf(pages: ReadonlyArray<IssueWorkPage>) {
  const handed = new Map<string, Set<string>>();
  const done = new Map<string, Set<string>>();
  const stalled = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, key: string, cursor: string) =>
    into.set(key, (into.get(key) ?? new Set()).add(cursor));
  // A forward chain hands each cursor out once; one handed out twice means the chain looped.
  const handedTimes = new Map<string, number>();
  for (const { asked, answer } of pages) {
    for (const [key, cursor] of Object.entries(answer.nextCursors)) {
      if (asked?.[key] === cursor) {
        add(stalled, key, cursor);
        continue;
      }
      add(handed, key, cursor);
      const id = `${key}\u0000${cursor}`;
      handedTimes.set(id, (handedTimes.get(id) ?? 0) + 1);
    }
    for (const [key, cursor] of Object.entries(asked ?? {})) {
      if (answer.nextCursors[key] !== cursor) add(done, key, cursor);
    }
  }
  const pending = new Map<string, string>();
  for (const [key, cursors] of handed) {
    for (const cursor of cursors) {
      if (!done.get(key)?.has(cursor) && !stalled.get(key)?.has(cursor)) pending.set(key, cursor);
    }
  }
  const looped = new Set(
    [...handedTimes].flatMap(([id, times]) => (times > 1 ? [id.split("\u0000")[0]!] : [])),
  );
  const stuck = [
    ...new Set([
      ...[...stalled.keys()].filter((key) =>
        [...stalled.get(key)!].some((cursor) => !done.get(key)?.has(cursor)),
      ),
      ...looped,
    ]),
  ];
  for (const key of looped) pending.delete(key);
  return { pending, stalled: stuck, started: pages.some((page) => page.asked === null) };
}

/**
 * The request after `pages`, or null once no scope has a page left to read. A short or empty
 * page that hands back a cursor is not the end; a scope whose continuation failed is not asked
 * again in this reading, while the others carry on. Newest-created first: an edit does not move
 * an item, and one created meanwhile only repeats a row, which the fold drops.
 */
export function nextIssueWorkRequest(
  base: IssueListInput,
  pages: ReadonlyArray<IssueWorkPage>,
  options: IssueWorkOptions = {},
): IssueListInput | null {
  const { cursors: _ignored, ...first } = base;
  const start: IssueListInput = { ...first, sort: "created" };
  const chain = chainOf(pages);
  if (!chain.started) return start;
  if (chain.pending.size === 0) return null;
  if (options.maxPages !== undefined && pages.length >= options.maxPages) return null;
  return { ...start, cursors: Object.fromEntries(chain.pending) };
}

const normalScope = (scope: string) => scope.trim().toLowerCase();

/**
 * Folds the answers of one reading, in any order. An issue read twice keeps its newer copy.
 * `scopes` drops entries of other scopes, for servers that ignore the listing's own `scopes`, and
 * names the ones no binding reads. Any error leaves the picture incomplete; a retry reads anew.
 */
export function foldIssueWorkPages(
  pages: ReadonlyArray<IssueWorkPage>,
  options: IssueWorkOptions = {},
): IssueWorkPicture {
  const wanted = options.scopes === undefined ? null : new Set(options.scopes.map(normalScope));
  const byIdentity = new Map<string, IssueListEntry>();
  const errors: IssueListProjectError[] = [];
  const trackers = new Map<string, IssueTrackerSummary>();
  // Servers that predate `scopes` name none; their every tracker counts.
  let read: Set<string> | null = null;
  const covered = new Set<string>();
  for (const { answer } of pages) {
    for (const entry of answer.entries) {
      if (wanted !== null && !wanted.has(normalScope(entry.scope))) continue;
      const identity = issueWorkIdentity(entry);
      const held = byIdentity.get(identity);
      if (held === undefined || Date.parse(entry.updatedAt) >= Date.parse(held.updatedAt)) {
        byIdentity.set(identity, entry);
      }
    }
    errors.push(...answer.errors);
    for (const tracker of answer.trackers) {
      trackers.set(`${tracker.tracker} ${tracker.host.toLowerCase()}`, tracker);
    }
    if (answer.scopes !== undefined) {
      read ??= new Set();
      for (const ref of answer.scopes) {
        read.add(normalScope(ref.scope));
        covered.add(`${ref.tracker} ${(ref.host ?? "").toLowerCase()}`);
      }
    }
  }
  const unconfiguredTrackers = [...trackers.entries()].flatMap(([key, tracker]) =>
    !tracker.configured && (read === null || covered.has(key)) ? [tracker] : [],
  );
  const missingScopes =
    wanted === null || read === null ? [] : [...wanted].filter((scope) => !read.has(scope));
  const chain = chainOf(pages);
  const pendingScopes = [...chain.pending.keys()];
  const items = [...byIdentity.values()];
  const byItemId = new Map<string, IssueListEntry>();
  for (const item of items) {
    if (item.itemId !== undefined) byItemId.set(itemKey(item, item.itemId), item);
  }
  return {
    items,
    byItemId,
    coverage: {
      complete:
        chain.started &&
        pendingScopes.length === 0 &&
        chain.stalled.length === 0 &&
        missingScopes.length === 0 &&
        errors.length === 0 &&
        unconfiguredTrackers.length === 0,
      errors,
      unconfiguredTrackers,
      pendingScopes,
      stalledScopes: chain.stalled,
      missingScopes,
    },
  };
}

export function resolveIssueParent(
  entry: IssueListEntry,
  picture: IssueWorkPicture,
): IssueParentResolution {
  const parent = entry.parent;
  if (parent === undefined) return { kind: "unknown" };
  if (parent === null) return { kind: "none" };
  const listed = picture.byItemId.get(itemKey(entry, parent.itemId));
  if (listed !== undefined) return { kind: "listed", entry: listed };
  return picture.coverage.complete
    ? { kind: "outside", itemId: parent.itemId, key: parent.key }
    : { kind: "unknown", itemId: parent.itemId, key: parent.key };
}
