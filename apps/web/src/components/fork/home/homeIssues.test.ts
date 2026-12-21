import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts/issue";
import { expect, it } from "vite-plus/test";
import { homeTrees, readHomeIssues } from "./homeIssues";

const projectId = ProjectId.make("personal");
const tracker = IssueTrackerKind.make("plane");
function issue(key: string, scope = "QM"): IssueListEntry {
  return {
    projectId,
    tracker,
    scope,
    host: "plane",
    key,
    displayKey: key,
    title: key,
    projectTitle: "Personal",
    url: `https://example.org/${key}`,
    author: null,
    state: { name: "Todo", category: "open" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  };
}

function page(
  entries: IssueListEntry[],
  nextCursors: IssueListResult["nextCursors"],
): IssueListResult {
  return {
    entries,
    nextCursors,
    errors: [],
    viewers: {},
    scopes: ["QM", "AI", "LAB"].map((scope) => ({ projectId, tracker, host: "plane", scope })),
    trackers: [
      {
        tracker,
        host: "plane",
        projectCount: 1,
        configured: true,
        detail: null,
        capabilities: null,
      },
    ],
  };
}

it("keeps only this project's Plane QM work and follows its cursor through short and empty pages", async () => {
  const requests: IssueListInput[] = [];
  const pages = [
    page([issue("QM-1"), issue("AI-1", "AI"), issue("LAB-1", "LAB")], {
      "plane qm": "next",
      "plane ai": "private",
    }),
    page([], { "plane qm": "last" }),
    page(
      [
        issue("QM-2"),
        issue("QM-3", "QM2"),
        { ...issue("QM-4"), projectId: ProjectId.make("other") },
        { ...issue("QM-5"), host: "other" },
        { ...issue("QM-6"), tracker: IssueTrackerKind.make("jira") },
        issue("AI-7"),
      ],
      {},
    ),
  ];
  const result = await readHomeIssues(projectId, async (input) => {
    requests.push(input);
    return pages.shift() ?? null;
  });
  expect(requests).toEqual([
    expect.objectContaining({ projectId, host: "plane", state: "all", scopes: ["QM"] }),
    expect.objectContaining({ scopes: ["QM"], cursors: { "plane qm": "next" } }),
    expect.objectContaining({ cursors: { "plane qm": "last" } }),
  ]);
  expect(result.items.map((item) => item.key)).toEqual(["QM-1", "QM-2"]);
  expect(result.status).toBe("partial");
});

it("distinguishes complete mixed-scope reads from a stalled QM continuation", async () => {
  const clean = await readHomeIssues(projectId, async (input) =>
    input.cursors
      ? page([issue("QM-2")], {})
      : page([issue("QM-1"), issue("AI-1", "AI")], { "plane qm": "next", "plane ai": "other" }),
  );
  expect(clean.status).toBe("complete");
  expect(clean.items.map((item) => item.key)).toEqual(["QM-1", "QM-2"]);
  const foreign = await readHomeIssues(projectId, async () =>
    page([issue("QM-1")], { "plane other/qm": "next" }),
  );
  expect(foreign.status).toBe("partial");
  const result = await readHomeIssues(projectId, async () =>
    page([issue("QM-1")], { "plane qm": "stuck" }),
  );
  expect(result.items).toHaveLength(1);
  expect(result.status).toBe("stalled");
});

it("never counts ordinary issues as Intake or walks their cursors on a legacy server", async () => {
  const requests: IssueListInput[] = [];
  const legacy = await readHomeIssues(
    projectId,
    async (input) => {
      requests.push(input);
      return page([issue("QM-1"), issue("AI-1", "AI")], { "plane qm": "next" });
    },
    { intake: true },
  );
  expect(requests).toEqual([expect.objectContaining({ scopes: ["QM"], intake: "pending" })]);
  expect(legacy.status).toBe("unsupported");
  expect(legacy.items).toEqual([]);
});

it("stops at a rate limit without losing previous pages, leaking errors, or claiming missing QM", async () => {
  const requests: IssueListInput[] = [];
  const limited = await readHomeIssues(projectId, async (input) => {
    requests.push(input);
    if (!input.cursors) return page([issue("QM-1")], { "plane qm": "next" });
    return {
      ...page([], { "plane qm": "again" }),
      scopes: [],
      errors: [{ projectId, projectTitle: "Personal", message: "Plane HTTP 429: do not display" }],
    };
  });
  expect(limited.status).toBe("rate-limited");
  expect(limited.items.map((item) => item.key)).toEqual(["QM-1"]);
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(limited)).not.toContain("do not display");
  const missing = await readHomeIssues(projectId, async () => ({ ...page([], {}), scopes: [] }));
  expect(missing.status).toBe("missing");
  const failed = await readHomeIssues(projectId, async () => null);
  expect(failed.status).toBe("error");
});

it("groups by stable parent IDs across states and preserves unresolved and standalone work", async () => {
  const rows: IssueListEntry[] = [
    { ...issue("QM-2"), itemId: "child", parent: { itemId: "parent", key: null } },
    { ...issue("QM-3"), parent: { itemId: "elsewhere", key: "QM-1" } },
    {
      ...issue("QM-1"),
      itemId: "parent",
      parent: null,
      state: { name: "Done", category: "closed" },
    },
    { ...issue("QM-4"), parent: null },
    issue("QM-5"),
  ];
  const whole = await readHomeIssues(projectId, async () => page(rows, {}));
  const trees = homeTrees(whole, rows);
  expect(
    trees.map((tree) => tree.map(({ item, depth, parent }) => [item.key, depth, parent.kind])),
  ).toEqual([
    [["QM-3", 0, "outside"]],
    [
      ["QM-1", 0, "none"],
      ["QM-2", 1, "listed"],
    ],
    [["QM-4", 0, "none"]],
    [["QM-5", 0, "unknown"]],
  ]);
  const partial = await readHomeIssues(projectId, async (input) =>
    input.cursors ? null : page(rows, { "plane qm": "next" }),
  );
  expect(homeTrees(partial, rows)[0]?.[0]?.parent.kind).toBe("unknown");
});
