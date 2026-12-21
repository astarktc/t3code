import {
  foldIssueWorkPages,
  nextIssueWorkRequest,
  resolveIssueParent,
  type IssueParentResolution,
  type IssueWorkPage,
  type IssueWorkPicture,
} from "@t3tools/client-runtime/fork/issueWorkPicture";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueListEntry,
  IssueListInput,
  IssueListResult,
  IssueRef,
  IssueScopeRef,
} from "@t3tools/contracts/issue";

function matchesScope(ref: IssueScopeRef, projectId: ProjectId) {
  return (
    ref.projectId === projectId &&
    ref.tracker === "plane" &&
    ref.host === "plane" &&
    ref.scope === "QM"
  );
}

export function isQuartermaster(ref: IssueRef, projectId: ProjectId) {
  return matchesScope(ref, projectId) && /^QM-[1-9]\d*$/.test(ref.key);
}

export function rateLimited(error: unknown): boolean {
  if (typeof error === "string") return /\b429\b|rate[ -]?limit|too many requests/i.test(error);
  return (
    typeof error === "object" &&
    error !== null &&
    (("reason" in error && error.reason === "rate-limited") ||
      ("status" in error && error.status === 429) ||
      ("detail" in error && typeof error.detail === "string" && rateLimited(error.detail)) ||
      ("message" in error && typeof error.message === "string" && rateLimited(error.message)))
  );
}

export interface HomeSnapshot extends IssueWorkPicture {
  readonly status:
    | "complete"
    | "partial"
    | "stalled"
    | "missing"
    | "error"
    | "rate-limited"
    | "unsupported";
}

const options = { scopes: ["QM"], maxPages: 20 };
const cursorKey = "plane qm";

function snapshot(pages: IssueWorkPage[], failure?: HomeSnapshot["status"]): HomeSnapshot {
  const picture = foldIssueWorkPages(pages, options);
  const { coverage } = picture;
  const status =
    coverage.stalledScopes.length && (!failure || failure === "partial")
      ? "stalled"
      : (failure ?? (coverage.complete ? "complete" : "partial"));
  return { ...picture, status, coverage: { ...coverage, complete: status === "complete" } };
}

export async function readHomeIssues(
  projectId: ProjectId,
  read: (input: IssueListInput) => Promise<IssueListResult | null | "rate-limited">,
  { intake = false, progress }: { intake?: boolean; progress?: (work: HomeSnapshot) => void } = {},
): Promise<HomeSnapshot> {
  const base: IssueListInput = {
    projectId,
    host: "plane",
    state: "all",
    scopes: options.scopes,
    limit: 100,
    ...(intake ? { intake: "pending" } : {}),
  };
  const pages: IssueWorkPage[] = [];
  let partial = false;
  let input = nextIssueWorkRequest(base, pages, options);
  while (input) {
    const answer = await read(input);
    if (!answer || answer === "rate-limited") return snapshot(pages, answer ?? "error");
    const trackers = answer.trackers.filter((t) => t.host === "plane" && t.tracker === "plane");
    const limited =
      trackers.some((t) => rateLimited(t.detail)) ||
      answer.errors.some((e) => rateLimited(e.message));
    const scopes = answer.scopes?.filter((scope) => matchesScope(scope, projectId));
    // Old servers ignore both filters. Project and account checks must precede the shared fold:
    // a sibling could otherwise win deduplication, supply a parent or start another cursor chain.
    const entries = answer.entries.filter((item) => {
      if (!isQuartermaster(item, projectId) || item.displayKey !== item.key) {
        if (item.scope === "QM" || item.key.startsWith("QM-")) partial = true;
        return false;
      }
      if (intake !== (item.intakeStatus === "pending")) {
        partial = true;
        return false;
      }
      return true;
    });
    const cursor = answer.nextCursors[cursorKey];
    if (
      !scopes ||
      Object.keys(answer.nextCursors).some(
        (key) => key !== cursorKey && /^plane (?:[^/]+\/)?qm$/i.test(key),
      )
    )
      partial = true;
    pages.push({
      asked: input.cursors ?? null,
      answer: {
        entries,
        scopes,
        trackers: trackers.map((t) => ({ ...t, detail: null })),
        nextCursors: cursor ? { [cursorKey]: cursor } : {},
        viewers: {},
        errors: [],
      },
    });
    if (limited) return snapshot(pages, "rate-limited");
    if (answer.errors.length || trackers.some((t) => !t.configured))
      return snapshot(pages, "error");
    if (
      intake &&
      (answer.entries.some((item) => item.intakeStatus !== "pending") ||
        (!entries.length && (!scopes?.length || scopes.length !== answer.scopes?.length)))
    )
      return snapshot(pages, "unsupported");
    if (scopes?.length === 0)
      return snapshot(pages, pages.length === 1 && !entries.length ? "missing" : "partial");
    if (trackers.length !== 1) return snapshot(pages, "error");
    input = nextIssueWorkRequest(base, pages, options);
    if (input && progress) progress(snapshot(pages));
  }
  return snapshot(pages, partial ? "partial" : undefined);
}

export interface HomeTreeRow {
  readonly item: IssueListEntry;
  readonly depth: number;
  readonly parent: IssueParentResolution;
}

export function homeTrees(picture: IssueWorkPicture, visible: readonly IssueListEntry[]) {
  const included = new Set(visible);
  const children = new Map<IssueListEntry, IssueListEntry[]>();
  const roots = [];
  for (const item of visible) {
    const parent = resolveIssueParent(item, picture);
    if (parent.kind !== "listed" || !included.has(parent.entry)) {
      roots.push(item);
      continue;
    }
    const siblings = children.get(parent.entry) ?? [];
    siblings.push(item);
    children.set(parent.entry, siblings);
  }
  const trees: HomeTreeRow[][] = [];
  const visit = (item: IssueListEntry, depth: number, tree: HomeTreeRow[]) => {
    if (!included.delete(item)) return;
    tree.push({ item, depth, parent: resolveIssueParent(item, picture) });
    for (const child of children.get(item) ?? []) visit(child, depth + 1, tree);
  };
  // A malformed cycle has no root. Visit any leftovers once rather than dropping their rows.
  for (const root of [...roots, ...included]) {
    if (!included.has(root)) continue;
    const tree: HomeTreeRow[] = [];
    visit(root, 0, tree);
    trees.push(tree);
  }
  return trees;
}
