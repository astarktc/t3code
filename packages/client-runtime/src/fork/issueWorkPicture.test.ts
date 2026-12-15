import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueListEntry,
  IssueListInput,
  IssueListResult,
  IssueTrackerKind,
  IssueTrackerSummary,
} from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import {
  foldIssueWorkPages,
  nextIssueWorkRequest,
  resolveIssueParent,
  type IssueWorkPage,
  type IssueWorkPicture,
} from "./issueWorkPicture.ts";

const PLANE = "plane" as IssueTrackerKind;
const qm = "qm" as ProjectId;
const AI = "plane ai";

function entry(
  sequence: number,
  overrides: Partial<IssueListEntry> = {},
  scope = "QM",
): IssueListEntry {
  const key = `${scope}-${sequence}`;
  return {
    tracker: PLANE,
    host: "plane",
    scope,
    key,
    displayKey: key,
    title: key,
    url: `https://plane.acme.test/acme/browse/${key}/`,
    author: null,
    state: { category: "open", name: "Todo" },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: qm,
    projectTitle: "Quartermaster",
    itemId: `i_${scope}_${sequence}`,
    parent: null,
    ...overrides,
  };
}

const TRACKER: IssueTrackerSummary = {
  tracker: PLANE,
  host: "plane",
  projectCount: 1,
  capabilities: null,
  configured: true,
  detail: null,
};

const QM_SCOPE = { projectId: qm, tracker: PLANE, host: "plane", scope: "QM" };

function answer(
  entries: ReadonlyArray<IssueListEntry>,
  nextCursors: Record<string, string> = {},
  extra: Partial<IssueListResult> = {},
): IssueListResult {
  return {
    viewers: {},
    trackers: [TRACKER],
    entries,
    errors: [],
    nextCursors,
    scopes: [QM_SCOPE],
    ...extra,
  };
}

const first = (result: IssueListResult): IssueWorkPage => ({ asked: null, answer: result });
const after = (asked: Record<string, string>, result: IssueListResult): IssueWorkPage => ({
  asked,
  answer: result,
});

/** Drives a reading the way a client does; `respond` answers the cursors each request names. */
function read(
  respond: (cursors: Readonly<Record<string, string>> | undefined) => IssueListResult,
  options: { readonly maxPages?: number } = {},
  base: IssueListInput = { state: "all", projectId: qm, scopes: ["QM"] },
) {
  const asked: IssueListInput[] = [];
  const pages: IssueWorkPage[] = [];
  for (let request = nextIssueWorkRequest(base, pages, options); request !== null;) {
    asked.push(request);
    pages.push({ asked: request.cursors ?? null, answer: respond(request.cursors) });
    if (asked.length > 100) throw new Error("the reading did not end");
    request = nextIssueWorkRequest(base, pages, options);
  }
  return { asked, pages };
}

const byQmCursor =
  (answers: Record<string, IssueListResult>) =>
  (cursors: Readonly<Record<string, string>> | undefined) => {
    const page = answers[cursors?.["plane qm"] ?? ""];
    if (page === undefined) throw new Error(`unexpected request ${JSON.stringify(cursors)}`);
    return page;
  };

describe("issue work picture (QM-564)", () => {
  it("reads past short and empty pages until no cursor is left, newest-created first", () => {
    const { asked, pages } = read(
      byQmCursor({
        "": answer([entry(1)], { "plane qm": "c1" }),
        // A filtered slice can come back empty and still hold more.
        c1: answer([], { "plane qm": "c2" }),
        c2: answer([entry(2), entry(3)]),
      }),
    );
    const base = { state: "all", projectId: qm, scopes: ["QM"], sort: "created" };
    expect(asked).toEqual([
      base,
      { ...base, cursors: { "plane qm": "c1" } },
      { ...base, cursors: { "plane qm": "c2" } },
    ]);
    const picture = foldIssueWorkPages(pages);
    expect(picture.items.map((item) => item.key)).toEqual(["QM-1", "QM-2", "QM-3"]);
    expect(picture.coverage).toEqual({
      complete: true,
      errors: [],
      unconfiguredTrackers: [],
      pendingScopes: [],
      stalledScopes: [],
      missingScopes: [],
    });
    // Before the last page arrives, the same pages are partial, not a smaller "complete" set.
    expect(foldIssueWorkPages(pages.slice(0, 2)).coverage).toMatchObject({
      complete: false,
      pendingScopes: ["plane qm"],
    });
    // The order answers arrive in does not change what they cover.
    expect(foldIssueWorkPages(pages.toReversed()).coverage.complete).toBe(true);
    expect(foldIssueWorkPages([pages[2]!, pages[0]!]).coverage).toMatchObject({
      complete: false,
      pendingScopes: ["plane qm"],
    });
  });

  it("has no page cap of its own: a long project is read to its end", () => {
    const length = 60;
    const { asked } = read((cursors) => {
      const at = Number(cursors?.["plane qm"] ?? "0");
      return answer([entry(at)], at + 1 < length ? { "plane qm": String(at + 1) } : {});
    });
    expect(asked).toHaveLength(length);
    // A caller's own budget stops it, and the reading stays partial.
    const capped = read(
      (cursors) => answer([], { "plane qm": `${Number(cursors?.["plane qm"] ?? "0") + 1}` }),
      { maxPages: 3 },
    );
    expect(capped.asked).toHaveLength(3);
    expect(foldIssueWorkPages(capped.pages).coverage.complete).toBe(false);
  });

  it("keeps one copy of an issue a shifted page repeats, the newer one", () => {
    const before = entry(2, { title: "old", updatedAt: "2026-12-02T00:00:00Z" });
    const newer = entry(2, { title: "new", updatedAt: "2026-12-03T00:00:00Z" });
    const picture = foldIssueWorkPages([
      first(answer([entry(1), newer], { "plane qm": "c1" })),
      after({ "plane qm": "c1" }, answer([before, entry(3)])),
    ]);
    expect(picture.items.map((item) => [item.key, item.title])).toEqual([
      ["QM-1", "QM-1"],
      ["QM-2", "new"],
      ["QM-3", "QM-3"],
    ]);
  });

  it("stops asking for a failed scope while the others finish, and reports it stalled", () => {
    const failed = { projectId: qm, projectTitle: "Quartermaster (QM)", message: "Rate limited" };
    const { asked, pages } = read((cursors) => {
      if (cursors === undefined) return answer([entry(1)], { "plane qm": "q1", [AI]: "a1" });
      const aiNext: Record<string, string> = cursors[AI] === "a1" ? { [AI]: "a2" } : {};
      // QM's continuation fails: the server hands its cursor back beside an error.
      return cursors["plane qm"] === undefined
        ? answer([entry(7, {}, "AI")], aiNext)
        : answer([entry(5, {}, "AI")], { "plane qm": "q1", ...aiNext }, { errors: [failed] });
    });
    expect(asked.map((request) => request.cursors)).toEqual([
      undefined,
      { "plane qm": "q1", [AI]: "a1" },
      // QM failed once and is not asked again in this reading; AI carries on to its end.
      { [AI]: "a2" },
    ]);
    expect(foldIssueWorkPages(pages).coverage).toMatchObject({
      complete: false,
      pendingScopes: [],
      stalledScopes: ["plane qm"],
    });
  });

  it("reports a continuation chain that loops back as stalled, not complete", () => {
    const { asked, pages } = read(
      byQmCursor({
        "": answer([entry(1)], { "plane qm": "c1" }),
        c1: answer([entry(2)], { "plane qm": "c2" }),
        c2: answer([entry(3)], { "plane qm": "c1" }),
      }),
    );
    expect(asked).toHaveLength(3);
    expect(foldIssueWorkPages(pages).coverage).toMatchObject({
      complete: false,
      pendingScopes: [],
      stalledScopes: ["plane qm"],
    });
  });

  it("is partial when a scope failed or its tracker is unusable, not for other hosts", () => {
    const failed = foldIssueWorkPages([
      first(
        answer(
          [entry(1)],
          {},
          {
            errors: [{ projectId: qm, projectTitle: "Quartermaster", message: "Rate limited" }],
          },
        ),
      ),
    ]);
    expect(failed.coverage.complete).toBe(false);
    expect(failed.coverage.errors).toHaveLength(1);
    const unconfigured = foldIssueWorkPages([
      first(answer([], {}, { trackers: [{ ...TRACKER, configured: false, detail: "No key" }] })),
    ]);
    expect(unconfigured.coverage).toMatchObject({ complete: false, pendingScopes: [] });
    expect(unconfigured.items).toEqual([]);
    expect(foldIssueWorkPages([]).coverage.complete).toBe(false);
    // A git host the answer names but this reading does not cover leaves it complete.
    const gitHost: IssueTrackerSummary = {
      ...TRACKER,
      tracker: "github" as IssueTrackerKind,
      host: "github.com",
      configured: false,
      detail: "Issues cannot be browsed for this host yet.",
    };
    const planeOnly = foldIssueWorkPages([
      first(answer([entry(1)], {}, { trackers: [TRACKER, gitHost] })),
    ]);
    expect(planeOnly.coverage).toMatchObject({ complete: true, unconfiguredTrackers: [] });
    // One scope name read on two hosts covers both trackers, whichever ref comes last.
    const githubQm = { ...QM_SCOPE, tracker: gitHost.tracker, host: gitHost.host };
    const twoHosts = foldIssueWorkPages([
      first(answer([entry(1)], {}, { trackers: [TRACKER, gitHost], scopes: [githubQm, QM_SCOPE] })),
    ]);
    expect(twoHosts.coverage).toMatchObject({ complete: false, unconfiguredTrackers: [gitHost] });
    // A server that predates `scopes` cannot say which hosts it read, so every tracker counts.
    const { scopes: _scopes, ...older } = answer([entry(1)], {}, { trackers: [TRACKER, gitHost] });
    expect(foldIssueWorkPages([first(older)]).coverage.complete).toBe(false);
  });

  it("reports a named scope no binding reads as missing, not as empty", () => {
    const unbound = foldIssueWorkPages([first(answer([], {}, { scopes: [] }))], {
      scopes: ["QM"],
    });
    expect(unbound.coverage).toMatchObject({ complete: false, missingScopes: ["qm"] });
    const bound = foldIssueWorkPages([first(answer([]))], { scopes: [" qm "] });
    expect(bound.coverage).toMatchObject({ complete: true, missingScopes: [] });
  });

  it("drops other scopes' entries a server that ignores `scopes` still sends", () => {
    const picture = foldIssueWorkPages(
      [first(answer([entry(1), entry(1, {}, "AI"), entry(2, {}, "LAB")]))],
      { scopes: ["qm"] },
    );
    expect(picture.items.map((item) => item.key)).toEqual(["QM-1"]);
  });

  it("tells a listed, closed, missing and unreported parent apart", () => {
    const parentOf = (sequence: number, key: string | null = `QM-${sequence}`) => ({
      parent: { itemId: `i_QM_${sequence}`, key },
    });
    const open = entry(1);
    const closed = entry(2, {
      state: { category: "closed", name: "Done" },
      stateGroup: "completed",
    });
    const children = [
      entry(10, parentOf(1)),
      entry(11, parentOf(2)),
      entry(12, parentOf(99)),
      entry(13, { parent: { itemId: "i_hidden", key: null } }),
      entry(14),
      (({ parent: _unreported, ...rest }) => rest)(entry(15)),
    ];
    const complete = foldIssueWorkPages([first(answer([open, closed, ...children]))]);
    const resolve = (picture: IssueWorkPicture) =>
      children.map((child) => resolveIssueParent(child, picture));
    expect(resolve(complete)).toEqual([
      { kind: "listed", entry: open },
      { kind: "listed", entry: closed },
      { kind: "outside", itemId: "i_QM_99", key: "QM-99" },
      { kind: "outside", itemId: "i_hidden", key: null },
      { kind: "none" },
      { kind: "unknown" },
    ]);
    // While pages remain, a parent not yet read is unknown, not missing.
    const partial = foldIssueWorkPages([first(answer([open, ...children], { "plane qm": "c1" }))]);
    expect(resolve(partial)[2]).toEqual({ kind: "unknown", itemId: "i_QM_99", key: "QM-99" });
  });
});
