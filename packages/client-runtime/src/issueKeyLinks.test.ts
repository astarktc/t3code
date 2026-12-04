import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import {
  issueKeyLinker,
  issueKeyMatches,
  mayContainIssueKey,
  wholeIssueKeyHref,
} from "./issueKeyLinks.ts";

const plane = IssueTrackerKind.make("plane");
const project = (id: string) =>
  ({
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("env"),
    repositoryIdentity: null,
  }) as never;
const projects = [project("p1"), project("p2")];

const connection = {
  tracker: plane,
  displayName: "Plane",
  host: "plane",
  scopeNoun: "project",
  credential: { label: "API key", helpUrl: null },
  connected: true,
  account: "julius",
  detail: null,
  workspace: "plane.acme.test/acme",
  fields: { site: "https://plane.acme.test", workspace: "acme" },
  scopes: [
    { key: "QM", name: "Quartermaster" },
    { key: "AI", name: "Assistant" },
  ],
};

const trackers = (
  overrides: Partial<IssueTrackerConnectionList> = {},
): IssueTrackerConnectionList =>
  ({
    trackers: [connection],
    bindings: { [ProjectId.make("p1")]: { tracker: plane, scope: "QM" } },
    ...overrides,
  }) as IssueTrackerConnectionList;

const keys = (text: string, list = trackers()) => {
  const linker = issueKeyLinker({ projects, trackers: list });
  return linker === null ? [] : issueKeyMatches(text, linker).map(({ key, href }) => [key, href]);
};

describe("issueKeyLinker", () => {
  it("links the keys of every project the connected Plane account reaches", () => {
    expect(keys("Started QM-438, then AI-7 (and LAB-1).")).toEqual([
      ["QM-438", "https://plane.acme.test/acme/browse/QM-438/"],
      ["AI-7", "https://plane.acme.test/acme/browse/AI-7/"],
    ]);
  });

  it.each([
    "UTF-8",
    "ISO-8601",
    "GPT-6",
    "src/QM-438.md",
    "QM-438-notes",
    "v1.QM-2",
    "QM-4.5",
    "qm-438",
    "XQM-438",
    "QM-0",
  ])("leaves %s as text", (text) => {
    expect(keys(text)).toEqual([]);
  });

  it("links nothing without a project bound to Plane or a working account", () => {
    expect(keys("QM-438", trackers({ bindings: {} }))).toEqual([]);
    expect(keys("QM-438", trackers({ trackers: [{ ...connection, account: null }] }))).toEqual([]);
    // The saved site must be the one the account's links name, or no link it makes resolves.
    expect(
      keys(
        "QM-438",
        trackers({ trackers: [{ ...connection, workspace: "plane.other.test/acme" }] }),
      ),
    ).toEqual([]);
  });

  it("links a scope only a binding names, through the account it is bound with", () => {
    const accountId = IssueTrackerAccountId.make("second");
    const list = trackers({
      trackers: [],
      accounts: [{ ...connection, accountId, scopes: [] }],
      bindings: {},
      accountBindings: {
        [ProjectId.make("p2")]: { tracker: plane, accountId, scope: "OPS" },
      },
    });
    expect(keys("OPS-3 and QM-1", list)).toEqual([
      ["OPS-3", "https://plane.acme.test/acme/browse/OPS-3/"],
    ]);
  });

  it("links a code span only when it is one key and nothing else", () => {
    const linker = issueKeyLinker({ projects, trackers: trackers() })!;
    expect(wholeIssueKeyHref(" QM-438 ", linker)).toBe(
      "https://plane.acme.test/acme/browse/QM-438/",
    );
    expect(wholeIssueKeyHref("see QM-438", linker)).toBeNull();
    expect(wholeIssueKeyHref("QM-438x", linker)).toBeNull();
    expect(wholeIssueKeyHref("UTF-8", linker)).toBeNull();
  });

  it("hands back the same linker for the same trackers and projects", () => {
    const list = trackers();
    expect(issueKeyLinker({ projects, trackers: list })).toBe(
      issueKeyLinker({ projects: [...projects], trackers: list }),
    );
  });
});

describe("mayContainIssueKey", () => {
  it.each([
    ["Done with QM-438.", true],
    ["no keys here, only utf-8", false],
  ])("classifies %s as %s", (text, expected) => {
    expect(mayContainIssueKey(text)).toBe(expected);
  });
});
