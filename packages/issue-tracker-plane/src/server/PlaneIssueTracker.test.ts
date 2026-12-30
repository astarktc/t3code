import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { parsePlaneIssueUrl } from "../shared/issueUrl.ts";
import * as PlaneApi from "./PlaneApi.ts";
import * as PlaneIssueTracker from "./PlaneIssueTracker.ts";

const STORED: IssueTrackerCredential = {
  token: "plane_api_stored",
  fields: { site: "plane.acme.test", workspace: "acme" },
};

const user = (id: string, displayName: string) => ({
  id,
  display_name: displayName,
  first_name: displayName,
  last_name: "",
  email: `${displayName.toLowerCase()}@acme.test`,
  avatar_url: null,
});
const JULIUS = user("u_julius", "julius");
const THEO = user("u_theo", "theo");

const state = (id: string, name: string, group: string, sequence: number, triage = false) => ({
  id,
  name,
  group,
  sequence,
  is_triage: triage,
});
const BACKLOG = state("s_backlog", "Backlog", "backlog", 15000);
const STARTED = state("s_started", "In Progress", "started", 35000);
const DONE = state("s_done", "Done", "completed", 45000);
const CANCELLED = state("s_cancelled", "Cancelled", "cancelled", 55000);
const PAUSED = state("s_paused", "Paused", "started", 70000);
const TRIAGE = state("s_triage", "Triage", "triage", 1000, true);

const QM = { id: "p_qm", identifier: "QM", name: "Quartermaster" };
const BUG = { id: "l_bug", name: "bug", color: "#ff0000" };

const item = (sequence: number, fields: Record<string, unknown> = {}) => ({
  id: `i_${sequence}`,
  name: `Item ${sequence}`,
  sequence_id: sequence,
  project: QM.id,
  state: STARTED,
  labels: [],
  assignees: [THEO],
  created_by: JULIUS,
  created_at: "2026-12-01T10:00:00.000000-06:00",
  updated_at: "2026-12-02T10:00:00.000000-06:00",
  completed_at: null,
  ...fields,
});

/** Plane's activity log as its serializer answers it, oldest first; the reply is newest first. */
const activity = (
  id: string,
  field: string | null,
  change: {
    readonly old?: string | null;
    readonly new?: string | null;
    readonly oldId?: string | null;
    readonly newId?: string | null;
  } = {},
) => ({
  id,
  verb: field === null ? "created" : "updated",
  field,
  old_value: change.old ?? null,
  new_value: change.new ?? null,
  old_identifier: change.oldId ?? null,
  new_identifier: change.newId ?? null,
  actor: JULIUS,
  created_at: "2026-12-03T18:09:31.694183-06:00",
});
const ACTIVITIES = [
  activity("a_created", null),
  activity("a_rename_1", "name", { old: "Draft", new: "Item 438 first" }),
  activity("a_backlog", "state", {
    old: "Backlog",
    new: "In Progress",
    oldId: BACKLOG.id,
    newId: STARTED.id,
  }),
  activity("a_bug", "labels", { old: "", new: "bug", newId: BUG.id }),
  activity("a_rename_2", "name", { old: "Item 438 first", new: "Item 438 second" }),
  activity("a_theo", "assignees", { old: "", new: "theo", newId: THEO.id }),
  activity("a_done", "state", {
    old: "In Progress",
    new: "Done",
    oldId: STARTED.id,
    newId: DONE.id,
  }),
  activity("a_paused", "state", { old: "Done", new: "Paused", oldId: DONE.id, newId: PAUSED.id }),
  activity("a_untheo", "assignees", { old: "theo", new: "", oldId: THEO.id }),
  activity("a_unbug", "labels", { old: "bug", new: "", oldId: BUG.id }),
  activity("a_describe", "description", { old: "<p>a</p>", new: "<p>b</p>" }),
  activity("a_rename_3", "name", { old: "Item 438 second", new: "Item 438 third" }),
  activity("a_relate", "relates_to", { old: "", new: "QM-1", oldId: "i_1" }),
  activity("a_rename", "name", { old: "Item 438 third", new: "Item 438" }),
  activity("a_cancel", "state", {
    old: "Paused",
    new: "Cancelled",
    oldId: PAUSED.id,
    newId: CANCELLED.id,
  }),
  // A state since deleted from the project: its group is unknown.
  activity("a_gone", "state", {
    old: "Cancelled",
    new: "Archived",
    oldId: CANCELLED.id,
    newId: "s_gone",
  }),
];
const event = (id: string, kind: string, detail: string | null) => ({
  id,
  kind,
  actor: { login: "julius", name: "julius", avatarUrl: null },
  createdAt: "2026-12-03T18:09:31.694183-06:00",
  detail,
});

const page = (results: ReadonlyArray<unknown>, next: string | null = null, total?: number) => ({
  results,
  next_cursor: next ?? "0:1:0",
  next_page_results: next !== null,
  ...(total === undefined ? {} : { total_count: total }),
});

interface Seen {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
}

const WS = "/api/v1/workspaces/acme";

/** Plane's serializers answer a `fields` request with those fields alone, on one item or a page. */
function project(answered: unknown, fields: string | null): unknown {
  if (fields === null || typeof answered !== "object" || answered === null) return answered;
  const keep = new Set(fields.split(","));
  const only = (entry: unknown) =>
    typeof entry === "object" && entry !== null
      ? Object.fromEntries(Object.entries(entry).filter(([key]) => keep.has(key)))
      : entry;
  return "results" in answered && Array.isArray(answered.results)
    ? { ...answered, results: answered.results.map(only) }
    : only(answered);
}

/** Answers each request by `METHOD /path`, the way the site would, once `hold` lets it go. */
function fakePlane(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
  hold: (seen: Seen) => Effect.Effect<void> = () => Effect.void,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          origin: url.origin,
          path: url.pathname,
          query: url.searchParams,
          headers: request.headers,
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[`${seen.method} ${seen.path}`];
        yield* hold(seen);
        const answered = answer?.(seen);
        const response =
          answered instanceof Response
            ? answered
            : answer === undefined
              ? Response.json({ error: `No answer for ${seen.path}` }, { status: 404 })
              : answered === undefined
                ? new Response(null, { status: 204 })
                : Response.json(project(answered, seen.query.get("fields")));
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );
  const tracker = PlaneIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<
            Pick<
              StandaloneIssueTrackerApi,
              | "create"
              | "comment"
              | "update"
              | "setState"
              | "getIssueLink"
              | "listCandidates"
              | "decideIntake"
            >
          >,
    ),
    Effect.provide(PlaneApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/qm", host: "plane", scope: "QM" };
const listInput = {
  ...target,
  state: "all",
  involvement: "all",
  viewer: "julius",
  limit: 30,
  sort: "updated",
} as const;

describe("PlaneIssueTracker", () => {
  it.effect("vets a credential against its own site, Access token included", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlane(
        {
          "GET /api/v1/users/me/": () => JULIUS,
          [`GET ${WS}/projects/`]: () => page([QM]),
        },
        null,
      );
      const api = yield* tracker;
      const probe = yield* api.probeCredential({
        token: "plane_api_new  cf-id.access  cf-secret",
        fields: { site: "https://Plane.Acme.test/acme/projects/", workspace: "acme" },
      });
      expect(probe).toEqual({
        account: "julius",
        workspace: "plane.acme.test/acme",
        scopes: [{ key: "QM", name: "Quartermaster" }],
      });
      expect(requests.map((request) => request.origin)).toEqual([
        "https://plane.acme.test",
        "https://plane.acme.test",
      ]);
      for (const request of requests) {
        expect(request.headers).toMatchObject({
          "x-api-key": "plane_api_new",
          "cf-access-client-id": "cf-id.access",
          "cf-access-client-secret": "cf-secret",
        });
        // Cloudflare refuses some default client signatures with `error code: 1010`.
        expect(request.headers["user-agent"]).toMatch(/^T3Code-IssueTracker-Plane\//);
        expect(request.path.endsWith("/")).toBe(true);
      }

      // The API key alone sends no Access headers; LAN installs need none.
      requests.length = 0;
      yield* api.probeCredential({ token: "plane_api_lan", fields: STORED.fields });
      expect(requests[0]?.headers["cf-access-client-id"]).toBeUndefined();

      const twoParts = yield* api
        .probeCredential({ token: "plane_api_x cf-id", fields: STORED.fields })
        .pipe(Effect.flip);
      expect(twoParts.reason).toBe("unauthenticated");
      const noSlug = yield* api
        .probeCredential({ token: "k", fields: { site: "plane.acme.test", workspace: "a/b" } })
        .pipe(Effect.flip);
      expect(noSlug.reason).toBe("unauthenticated");
    }),
  );

  it.effect("names every work item by a link that resolves back to the probed workspace", () =>
    Effect.gen(function* () {
      const { tracker } = fakePlane({
        "GET /api/v1/users/me/": () => JULIUS,
        [`GET ${WS}/projects/`]: () => page([QM]),
        [`GET ${WS}/projects/p_qm/work-items/`]: () => page([item(438)]),
      });
      const api = yield* tracker;
      const probe = yield* api.probeCredential(STORED);
      const [listed] = (yield* api.listIssues(listInput)).items;
      expect(listed?.url).toBe("https://plane.acme.test/acme/browse/QM-438/");
      const link = api.parseIssueUrl(new URL(listed!.url));
      expect(link).toEqual({
        host: "plane",
        workspace: probe.workspace,
        scope: "QM",
        key: "QM-438",
      });
      // The same path on another site, or another workspace, names a different workspace.
      expect(
        api.parseIssueUrl(new URL("https://plane.evil.test/acme/browse/QM-438/"))?.workspace,
      ).not.toBe(probe.workspace);
      expect(
        api.parseIssueUrl(new URL("https://plane.acme.test/other/browse/QM-438"))?.workspace,
      ).not.toBe(probe.workspace);
    }),
  );

  it.each([
    "https://plane.acme.test/acme/browse/qm-438/",
    "https://plane.acme.test/acme/browse/QM-0/",
    "https://plane.acme.test/acme/browse/QM-438/comments/",
    "https://plane.acme.test/acme/projects/QM-438/",
    "https://plane.acme.test/browse/QM-438/",
    "ftp://plane.acme.test/acme/browse/QM-438/",
  ])("leaves %s unrecognised", (url) => {
    expect(parsePlaneIssueUrl(new URL(url))).toBeNull();
  });

  it.effect("filters a listing from the pages it reads, never item by item", () =>
    Effect.gen(function* () {
      const pages: Record<string, unknown> = {
        "": page(
          [
            item(5, { labels: [BUG] }),
            item(4, { state: DONE, labels: [BUG], completed_at: "2026-12-02T00:00:00Z" }),
            item(3, { labels: [BUG], assignees: [JULIUS] }),
          ],
          "100:1:0",
        ),
        "100:1:0": page([item(2, { labels: [BUG] }), item(1)], null),
      };
      const orders: Array<string | null> = [];
      const { tracker, requests } = fakePlane({
        [`GET ${WS}/projects/`]: () => page([QM]),
        [`GET ${WS}/projects/p_qm/work-items/`]: ({ query }) => {
          orders.push(query.get("order_by"));
          expect(query.get("expand")).toBe("state,labels,assignees,created_by,parent");
          expect(query.get("fields")).not.toContain("description_html");
          return pages[query.get("cursor") ?? ""];
        },
      });
      const api = yield* tracker;
      const listed = yield* api.listIssues({
        ...listInput,
        state: "open",
        labels: ["Bug"],
        assignee: "theo",
        sort: "created",
      });
      expect(listed.items.map((entry) => entry.key)).toEqual(["QM-5", "QM-2"]);
      expect(listed.nextCursor).toBeNull();
      expect(orders).toEqual(["-created_at", "-created_at"]);
      expect(listed.items[0]).toMatchObject({
        title: "Item 5",
        author: { login: "julius" },
        assignees: [{ login: "theo" }],
        labels: [{ name: "bug", color: "#ff0000" }],
        state: { category: "open", name: "In Progress" },
      });
      expect(requests.map((request) => request.path)).toEqual([
        `${WS}/projects/`,
        `${WS}/projects/p_qm/work-items/`,
        `${WS}/projects/p_qm/work-items/`,
      ]);

      const mine = yield* api.listIssues({ ...listInput, involvement: "authored", viewer: "theo" });
      expect(mine.items).toEqual([]);
      const mentioned = yield* api
        .listIssues({ ...listInput, involvement: "mentioned", viewer: "julius" })
        .pipe(Effect.flip);
      expect(mentioned.reason).toBe("failed");
    }),
  );

  it.effect("hands out at most `limit` rows per slice, each match once, in every scope", () =>
    Effect.gen(function* () {
      const AI = { id: "p_ai", identifier: "AI", name: "Life admin" };
      const closed = { state: DONE, completed_at: "2026-12-02T00:00:00Z" };
      const inAi = (sequence: number, fields: Record<string, unknown> = {}) => ({
        ...item(sequence, fields),
        id: `a_${sequence}`,
        project: AI.id,
      });
      const pages: Record<string, Record<string, unknown>> = {
        [QM.id]: {
          "": page([item(9), item(8, closed), item(7), item(6)], "100:1:0"),
          "100:1:0": page([item(5, closed), item(4, closed)], "100:2:0"),
          "100:2:0": page([item(3), item(2, closed), item(1)], null),
        },
        [AI.id]: {
          "": page([inAi(3, closed), inAi(2), inAi(1)], null),
        },
      };
      const { tracker, requests } = fakePlane({
        [`GET ${WS}/projects/`]: () => page([QM, AI]),
        [`GET ${WS}/projects/p_qm/work-items/`]: ({ query }) =>
          pages[QM.id]![query.get("cursor") ?? ""],
        [`GET ${WS}/projects/p_ai/work-items/`]: ({ query }) =>
          pages[AI.id]![query.get("cursor") ?? ""],
        [`GET ${WS}/work-items/search/`]: () => ({
          issues: [{ id: "i_9" }, { id: "i_6" }, { id: "i_3" }],
        }),
      });
      const api = yield* tracker;
      const drain = Effect.fn(function* (
        input: Partial<Parameters<typeof api.listIssues>[0]> & { readonly state: "open" },
      ) {
        const slices: string[][] = [];
        let cursor: string | undefined;
        do {
          const read = yield* api.listIssues({ ...listInput, ...input, limit: 1, cursor });
          slices.push(read.items.map((entry) => entry.key));
          cursor = read.nextCursor ?? undefined;
        } while (cursor !== undefined && slices.length < 20);
        return slices;
      });

      const open = yield* drain({ state: "open" });
      expect(open).toEqual([["QM-9"], ["QM-7"], ["QM-6"], ["QM-3"], ["QM-1"]]);
      expect(yield* drain({ state: "open", scope: "AI" })).toEqual([["AI-2"], ["AI-1"]]);
      // Resuming within a page asks Plane for that page again, not the next one.
      const cursors = requests
        .filter((request) => request.path.endsWith("/p_qm/work-items/"))
        .map((request) => request.query.get("cursor"));
      expect(cursors).toEqual([null, null, null, "100:1:0", "100:2:0", "100:2:0"]);

      // Through Plane's search: the hit count travels with the row, so the slice ends with the
      // last hit instead of reading the hitless page Plane says comes after it.
      pages[QM.id]!["100:2:0"] = page([item(3), item(2, closed), item(1)], "100:3:0");
      pages[QM.id]!["100:3:0"] = Response.json({ error: "not to be read" }, { status: 500 });
      requests.length = 0;
      expect(yield* drain({ state: "open", query: "item" })).toEqual([
        ["QM-9"],
        ["QM-6"],
        ["QM-3"],
      ]);
      expect(requests.some((request) => request.query.get("cursor") === "100:3:0")).toBe(false);
    }),
  );

  it.effect(
    "narrows a listing by Plane's own search, reading pages until every hit is listed",
    () =>
      Effect.gen(function* () {
        // Plane's search answers these fields alone, in no particular order.
        const hit = (sequence: number) => ({
          name: `Item ${sequence}`,
          id: `i_${sequence}`,
          sequence_id: sequence,
          project__identifier: "QM",
          project_id: QM.id,
          workspace__slug: "acme",
        });
        let hits = [hit(2), hit(5)];
        let searching = "item";
        let pages: Record<string, unknown> = {
          "": page([item(6), item(5), item(4, { state: DONE })], "100:1:0"),
          "100:1:0": page([item(3), item(2), item(1)], "100:2:0"),
          "100:2:0": page([item(12), item(0)], null),
        };
        const keys = (listed: { readonly items: ReadonlyArray<{ readonly key: string }> }) =>
          listed.items.map((entry) => entry.key);
        const { tracker, requests } = fakePlane({
          [`GET ${WS}/projects/`]: () => page([QM]),
          [`GET ${WS}/work-items/search/`]: ({ query }) => {
            expect(query.get("search")).toBe(searching);
            expect(query.get("project_id")).toBe(QM.id);
            expect(query.get("limit")).toBe("100");
            return { issues: hits };
          },
          [`GET ${WS}/projects/p_qm/work-items/`]: ({ query }) => pages[query.get("cursor") ?? ""],
        });
        const api = yield* tracker;
        expect(api.capabilities.search).toBe(true);
        const listed = yield* api.listIssues({ ...listInput, query: " item " });
        expect(listed.items.map((entry) => entry.key)).toEqual(["QM-5", "QM-2"]);
        expect(listed.nextCursor).toBeNull();
        expect(requests.map((request) => request.path)).toEqual([
          `${WS}/projects/`,
          `${WS}/work-items/search/`,
          `${WS}/projects/p_qm/work-items/`,
          `${WS}/projects/p_qm/work-items/`,
        ]);

        // No hit, no listing.
        hits = [];
        requests.length = 0;
        expect((yield* api.listIssues({ ...listInput, query: "item" })).items).toEqual([]);
        expect(requests.map((request) => request.path)).toEqual([`${WS}/work-items/search/`]);

        // A full answer may have left matches out, so the listing matches the text itself.
        hits = Array.from({ length: 100 }, (_, index) => hit(1_000 + index));
        const broad = yield* api.listIssues({ ...listInput, query: "item", state: "open" });
        expect(broad.items.map((entry) => entry.key)).toEqual([
          "QM-6",
          "QM-5",
          "QM-3",
          "QM-2",
          "QM-1",
          "QM-12",
          "QM-0",
        ]);

        // That match is Plane's own: a title or the project identifier holding the text, or the
        // work item's number standing whole in it. A full answer finds what a short one does.
        const others = (count: number) =>
          Array.from({ length: count }, (_, index) => hit(2_000 + index));
        searching = "release 1";
        hits = [hit(1), ...others(98)];
        expect(keys(yield* api.listIssues({ ...listInput, query: searching }))).toEqual(["QM-1"]);
        hits = [hit(1), ...others(99)];
        expect(keys(yield* api.listIssues({ ...listInput, query: searching }))).toEqual(["QM-1"]);
        // A full answer that left QM-1 out still finds it, by its number alone.
        hits = others(100);
        expect(keys(yield* api.listIssues({ ...listInput, query: searching }))).toEqual(["QM-1"]);
        // QM-12's key holds "QM-1", but Plane matches the number 1 alone.
        searching = "QM-1";
        expect(keys(yield* api.listIssues({ ...listInput, query: searching }))).toEqual(["QM-1"]);

        // A later slice carries on from the hits the earlier ones listed, and stops after the
        // last. A hit another filter leaves out was listed all the same.
        const run = (from: number, to: number, fields: Record<string, unknown> = {}) =>
          Array.from({ length: to - from + 1 }, (_, index) => item(from + index, fields));
        searching = "item";
        hits = run(100, 139).map((entry) => hit(entry.sequence_id));
        pages = {
          "": page([...run(100, 129), ...run(130, 131, { state: DONE })], "p1"),
          p1: page([...run(132, 135), item(50)], "p2"),
          p2: page(run(136, 137), "p3"),
          p3: page([item(138), item(139, { state: DONE })], "p4"),
          p4: page([item(40)], "p5"),
          p5: page([item(41)], "p6"),
          p6: page([item(42)], "p7"),
          p7: page([item(43)], null),
        };
        const first = yield* api.listIssues({ ...listInput, query: searching, state: "open" });
        expect(keys(first)).toEqual(run(100, 129).map((entry) => `QM-${entry.sequence_id}`));
        expect(first.nextCursor).not.toBeNull();
        requests.length = 0;
        const rest = yield* api.listIssues({
          ...listInput,
          query: searching,
          state: "open",
          cursor: first.nextCursor!,
        });
        expect(keys(rest)).toEqual(run(132, 138).map((entry) => `QM-${entry.sequence_id}`));
        expect(rest.nextCursor).toBeNull();
        expect(
          requests.flatMap((request) =>
            request.path === `${WS}/projects/p_qm/work-items/` ? [request.query.get("cursor")] : [],
          ),
        ).toEqual(["p1", "p2", "p3"]);
      }),
  );

  it.effect("reads a work item with its comments and its project's workflow", () =>
    Effect.gen(function* () {
      const renamed = (id: string, title: string) => () => ({ id, new_value: title });
      const { tracker, requests } = fakePlane({
        "GET /api/v1/users/me/": () => JULIUS,
        [`GET ${WS}/work-items/QM-438/`]: () =>
          item(438, {
            state: CANCELLED,
            completed_at: "2026-12-03T00:00:00Z",
            description_html:
              '<div><p>Why <strong>now</strong></p><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li></ul></div>',
          }),
        [`GET ${WS}/projects/p_qm/work-items/i_438/comments/`]: ({ query }) => {
          expect(query.get("expand")).toBe("actor");
          return page(
            [
              {
                id: "c1",
                actor: THEO,
                comment_html: "<p>Hi <code>x</code></p>",
                created_at: "2026-12-02T11:00:00Z",
              },
            ],
            "50:1:0",
            51,
          );
        },
        [`GET ${WS}/projects/p_qm/states/`]: () =>
          page([PAUSED, DONE, TRIAGE, CANCELLED, STARTED, BACKLOG]),
        [`GET ${WS}/projects/p_qm/work-items/i_438/activities/`]: ({ query }) => {
          expect(query.get("order_by")).toBe("-created_at");
          expect(query.get("expand")).toBe("actor");
          // A description edit's values are both whole bodies.
          const fields = query.get("fields")?.split(",") ?? [];
          expect(fields).toContain("new_identifier");
          expect(fields).not.toContain("old_value");
          expect(fields).not.toContain("new_value");
          return page(ACTIVITIES.toReversed());
        },
        [`GET ${WS}/projects/p_qm/labels/`]: () => page([BUG]),
        [`GET ${WS}/members/`]: () => [JULIUS, THEO],
        // Only the newest renames are read for their titles, and one of those reads fails.
        [`GET ${WS}/projects/p_qm/work-items/i_438/activities/a_rename/`]: renamed(
          "a_rename",
          "Item 438",
        ),
        [`GET ${WS}/projects/p_qm/work-items/i_438/activities/a_rename_3/`]: () =>
          Response.json({ error: "Boom" }, { status: 500 }),
        [`GET ${WS}/projects/p_qm/work-items/i_438/activities/a_rename_2/`]: renamed(
          "a_rename_2",
          "Item 438 second",
        ),
        [`GET ${WS}/projects/p_qm/work-items/i_438/activities/a_rename_1/`]: renamed(
          "a_rename_1",
          "Item 438 first",
        ),
      });
      const api = yield* tracker;
      expect(api.capabilities.events).toBe(true);
      expect(yield* api.getIssueLink({ ...target, key: "QM-438" })).toEqual({
        title: "Item 438",
        url: "https://plane.acme.test/acme/browse/QM-438/",
        displayKey: "QM-438",
      });
      const more = yield* api.getComments({ ...target, key: "QM-438", cursor: "50:1:0" });
      expect(more).toMatchObject({ comments: [{ id: "c1", body: "Hi `x`" }] });
      const detail = yield* api.getIssue({ ...target, key: "qm-438" });
      expect(detail).toMatchObject({
        key: "QM-438",
        url: "https://plane.acme.test/acme/browse/QM-438/",
        body: "Why **now**\n\n- [x] done",
        viewer: "julius",
        commentCount: 51,
        commentsCursor: "50:1:0",
        state: { category: "closed", name: "Cancelled", closeReason: "not planned" },
        closedAt: "2026-12-03T00:00:00Z",
        comments: [{ id: "c1", author: { login: "theo" }, body: "Hi `x`", url: null }],
      });
      expect(detail.events).toEqual([
        event("a_rename_1", "renamed", null),
        event("a_backlog", "state-changed", "In Progress"),
        event("a_bug", "labeled", "bug"),
        event("a_rename_2", "renamed", "Item 438 second"),
        event("a_theo", "assigned", "theo"),
        event("a_done", "closed", "Done"),
        event("a_paused", "reopened", "Paused"),
        event("a_untheo", "unassigned", "theo"),
        event("a_unbug", "unlabeled", "bug"),
        event("a_rename_3", "renamed", null),
        event("a_rename", "renamed", "Item 438"),
        event("a_cancel", "closed", "Cancelled"),
        // A state since deleted from the project has neither a group nor a name.
        event("a_gone", "state-changed", null),
      ]);
      expect(requests.filter((request) => request.path.includes("/activities/a_")).length).toBe(3);
      // Workflow order by group, then Plane's sequence; intake triage is not a workflow state.
      expect(detail.states.map((entry) => entry.name)).toEqual([
        "Backlog",
        "In Progress",
        "Paused",
        "Done",
        "Cancelled",
      ]);
    }),
  );

  it.effect("reads ids, parents, priority, calendar dates and state groups from the page", () =>
    Effect.gen(function* () {
      const AI = { id: "p_ai", identifier: "AI", name: "Life admin" };
      const parent = (id: string, sequence: number, projectId = QM.id) => ({
        id,
        sequence_id: sequence,
        project_id: projectId,
      });
      const listed = [
        item(10, {
          parent: parent("i_5", 5),
          priority: "high",
          start_date: null,
          target_date: "2026-12-20",
          labels: [BUG],
        }),
        item(11, { parent: null, priority: "none", target_date: null, state: DONE }),
        item(12, { parent: parent("i_ai3", 3, AI.id), priority: "urgent", state: TRIAGE }),
        // A parent in a project this account cannot see keeps its id and loses its key.
        item(13, { parent: parent("i_hidden", 8, "p_hidden") }),
        // A Plane without the parent expansion answers the id alone.
        item(14, { parent: "i_99" }),
        // Older Plane expands no parent to an object of nulls.
        item(15, { parent: { id: null, sequence_id: null, project_id: null } }),
        // Unexpanded labels, an unknown priority and a timestamp are not guessed at.
        item(16, {
          labels: ["l_bug"],
          created_by: "u_julius",
          priority: "p1",
          target_date: "2026-12-20T00:00:00Z",
        }),
      ];
      const { tracker, requests } = fakePlane({
        "GET /api/v1/users/me/": () => JULIUS,
        [`GET ${WS}/projects/`]: () => page([QM, AI]),
        [`GET ${WS}/projects/p_qm/work-items/`]: ({ query }) => {
          expect(query.get("fields")?.split(",")).toEqual(
            expect.arrayContaining(["parent", "priority", "start_date", "target_date"]),
          );
          return page(listed);
        },
        [`GET ${WS}/work-items/QM-10/`]: () => listed[0],
        [`GET ${WS}/projects/p_qm/work-items/i_10/comments/`]: () => page([]),
        [`GET ${WS}/projects/p_qm/states/`]: () => page([STARTED]),
        [`GET ${WS}/projects/p_qm/work-items/i_10/activities/`]: () => page([]),
      });
      const api = yield* tracker;
      const { items } = yield* api.listIssues({ ...listInput, limit: 100 });
      const picture = items.map(
        ({
          key,
          itemId,
          parent,
          priority,
          stateGroup,
          startDate,
          targetDate,
          unavailableFields,
        }) => ({
          key,
          itemId,
          parent,
          priority,
          stateGroup,
          startDate,
          targetDate,
          unavailableFields,
        }),
      );
      const none = {
        priority: undefined,
        startDate: undefined,
        targetDate: undefined,
        unavailableFields: undefined,
      };
      expect(picture).toEqual([
        {
          ...none,
          key: "QM-10",
          itemId: "i_10",
          parent: { itemId: "i_5", key: "QM-5" },
          priority: "high",
          stateGroup: "started",
          startDate: null,
          targetDate: "2026-12-20",
        },
        {
          ...none,
          key: "QM-11",
          itemId: "i_11",
          parent: null,
          priority: "none",
          stateGroup: "completed",
          targetDate: null,
        },
        {
          ...none,
          key: "QM-12",
          itemId: "i_12",
          parent: { itemId: "i_ai3", key: "AI-3" },
          priority: "urgent",
          stateGroup: "triage",
        },
        {
          ...none,
          key: "QM-13",
          itemId: "i_13",
          parent: { itemId: "i_hidden", key: null },
          stateGroup: "started",
        },
        {
          ...none,
          key: "QM-14",
          itemId: "i_14",
          parent: { itemId: "i_99", key: null },
          stateGroup: "started",
        },
        { ...none, key: "QM-15", itemId: "i_15", parent: null, stateGroup: "started" },
        {
          ...none,
          key: "QM-16",
          itemId: "i_16",
          parent: undefined,
          stateGroup: "started",
          unavailableFields: ["labels", "author"],
        },
      ]);
      // A summary without a field leaves it out rather than sending undefined.
      expect("parent" in items[6]!).toBe(false);
      // One page and the kept project list: no read per item, per parent or per project.
      expect(requests.map((request) => request.path)).toEqual([
        `${WS}/projects/`,
        `${WS}/projects/p_qm/work-items/`,
      ]);

      const detail = yield* api.getIssue({ ...target, key: "QM-10" });
      expect(detail).toMatchObject({
        itemId: "i_10",
        parent: { itemId: "i_5", key: "QM-5" },
        priority: "high",
        stateGroup: "started",
        startDate: null,
        targetDate: "2026-12-20",
      });
    }),
  );

  it.effect("opens a pending Intake entry with its comments when its key has no work item", () =>
    Effect.gen(function* () {
      const entry = (sequence: number, status: number, name: string) => ({
        id: `in_${sequence}`,
        status,
        issue: `i_${sequence}`,
        created_at: "2026-12-14T09:00:00Z",
        issue_detail: {
          id: `i_${sequence}`,
          name,
          sequence_id: sequence,
          priority: "medium",
          description_html:
            "<p>Show pending entries.</p><p><strong>Recommendation:</strong> accept.</p>",
          created_at: "2026-12-14T09:00:00Z",
          updated_at: "2026-12-14T10:00:00Z",
          state: TRIAGE,
          labels: [BUG.id],
          assignees: [THEO.id],
          created_by: JULIUS.id,
        },
      });
      const comment = (id: string, words: string) => ({
        id,
        comment_html: `<p>${words}</p>`,
        actor: JULIUS,
        created_at: "2026-12-15T09:00:00Z",
      });
      let intake: () => unknown = () =>
        page([entry(548, -1, "Declined idea"), entry(549, -2, "Pending idea")]);
      const { tracker, requests } = fakePlane({
        "GET /api/v1/users/me/": () => JULIUS,
        [`GET ${WS}/projects/`]: () => page([QM]),
        [`GET ${WS}/work-items/QM-438/`]: () => item(438),
        [`GET ${WS}/projects/p_qm/work-items/i_438/comments/`]: () => page([]),
        [`GET ${WS}/projects/p_qm/states/`]: () => page([TRIAGE, DONE, BACKLOG]),
        [`GET ${WS}/projects/p_qm/work-items/i_438/activities/`]: () => page([]),
        [`GET ${WS}/projects/p_qm/intake-issues/`]: () => intake(),
        [`GET ${WS}/projects/p_qm/work-items/i_549/comments/`]: ({ query }) =>
          query.get("cursor") === null
            ? page([comment("c_2", "Newer")], "50:1:0", 2)
            : page([comment("c_1", "Older")], null, 2),
        [`GET ${WS}/projects/p_qm/labels/`]: () => page([BUG]),
        [`GET ${WS}/members/`]: () => [JULIUS, THEO],
        // Plane answers 404 by key for every Intake entry and for numbers nobody has.
      });
      const api = yield* tracker;

      const pending = yield* api.getIssue({ ...target, key: "QM-549" });
      expect(pending).toMatchObject({
        key: "QM-549",
        title: "Pending idea",
        itemId: "i_549",
        intakeStatus: "pending",
        stateGroup: "triage",
        state: { category: "open", name: "Pending in Intake" },
        priority: "medium",
        body: "Show pending entries.\n\n**Recommendation:** accept.",
        url: "https://plane.acme.test/acme/projects/p_qm/intake?currentTab=open&inboxIssueId=i_549",
        viewerPermissions: {
          setState: true,
          // Only a client that can say which proposal it shows is offered a comment.
          comment: false,
          intakeComment: true,
          edit: false,
          labels: false,
          assignees: false,
        },
        // Where accepting may put it, never the triage state it sits in.
        states: [
          { category: "open", name: "Backlog" },
          { category: "closed", name: "Done" },
        ],
        comments: [{ id: "c_2", body: "Newer" }],
        commentsCursor: "50:1:0",
        commentCount: 2,
        // The entry names labels and people by id; the kept metadata names them.
        author: { login: "julius" },
        assignees: [{ login: "theo" }],
        labels: [{ name: "bug", color: "#ff0000" }],
      });
      expect(pending.unavailableFields).toBeUndefined();
      expect(pending.commentsUnavailable).toBeUndefined();
      const older = yield* api.getComments({
        ...target,
        key: "QM-549",
        cursor: pending.commentsCursor!,
      });
      expect(older).toMatchObject({ comments: [{ body: "Older" }], nextCursor: null });

      // Declined, unknown and other-project keys stay missing, never pending.
      for (const key of ["QM-548", "QM-999", "XX-1"]) {
        const missing = yield* api.getIssue({ ...target, key }).pipe(Effect.flip);
        expect(missing.reason).toBe("not-found");
      }
      // An ordinary work item never reads Intake.
      requests.length = 0;
      const ordinary = yield* api.getIssue({ ...target, key: "QM-438" });
      expect(ordinary.intakeStatus).toBeUndefined();
      expect(requests.some((request) => request.path.endsWith("/intake-issues/"))).toBe(false);

      // An Intake read that fails for another reason says so instead of "missing".
      intake = () => new Response("{}", { status: 429, headers: { "retry-after": "30" } });
      const limited = yield* api.getIssue({ ...target, key: "QM-549" }).pipe(Effect.flip);
      expect(limited.reason).toBe("rate-limited");

      // An ordinary comment, move or edit never reaches the entry, as an agent's or an older client's.
      intake = () => page([entry(548, -1, "Declined idea"), entry(549, -2, "Pending idea")]);
      requests.length = 0;
      const commented = yield* api
        .comment({ ...target, key: "QM-549", body: "x" })
        .pipe(Effect.flip);
      expect(commented.reason).toBe("not-found");
      const moved = yield* api
        .setState({ ...target, key: "QM-549", state: "Backlog" })
        .pipe(Effect.flip);
      expect(moved.reason).toBe("not-found");
      yield* api.update({ ...target, key: "QM-549", title: "x" }).pipe(Effect.flip);
      expect(requests.filter((request) => request.method !== "GET")).toEqual([]);
    }),
  );

  it.effect("lists pending Intake entries alone, read from Plane's every-status pages", () =>
    Effect.gen(function* () {
      const entry = (sequence: number, status: number, name = `Idea ${sequence}`) => ({
        id: `in_${sequence}`,
        status,
        issue: `i_${sequence}`,
        created_at: "2026-12-14T09:00:00Z",
        issue_detail: {
          id: `i_${sequence}`,
          name,
          sequence_id: sequence,
          priority: "high",
          created_at: "2026-12-14T09:00:00Z",
          updated_at: "2026-12-14T10:00:00Z",
        },
      });
      const pages: Record<string, unknown> = {
        "": page(
          [
            entry(9, -1),
            {
              ...entry(8, -2, "Tracker detail"),
              issue_detail: {
                ...entry(8, -2, "Tracker detail").issue_detail,
                labels: [BUG.id],
                assignees: [THEO.id],
                created_by: JULIUS.id,
              },
            },
            entry(7, 1),
          ],
          "100:1:0",
        ),
        "100:1:0": page(
          [
            entry(6, 0),
            entry(5, 2),
            entry(4, -2, "Intake list"),
            // Plane says outright that nobody is named here, unlike entry 4, which omits it.
            {
              ...entry(3, -2, "Third"),
              issue_detail: {
                ...entry(3, -2, "Third").issue_detail,
                labels: [],
                assignees: [],
                created_by: null,
              },
            },
          ],
          null,
        ),
      };
      const { tracker, requests } = fakePlane({
        [`GET ${WS}/projects/`]: () => page([QM]),
        [`GET ${WS}/projects/p_qm/intake-issues/`]: ({ query }) => pages[query.get("cursor") ?? ""],
        [`GET ${WS}/projects/p_qm/labels/`]: () => page([BUG]),
        // People Plane will not list stay unavailable rather than shown as nobody.
        [`GET ${WS}/members/`]: () => Response.json({ error: "Boom" }, { status: 500 }),
      });
      const api = (yield* tracker) as StandaloneIssueTrackerApi &
        Required<Pick<StandaloneIssueTrackerApi, "listIntake">>;
      const all = yield* api.listIntake(listInput);
      expect(all.nextCursor).toBeNull();
      expect(all.items).toEqual([
        expect.objectContaining({
          key: "QM-8",
          title: "Tracker detail",
          itemId: "i_8",
          intakeStatus: "pending",
          stateGroup: "triage",
          priority: "high",
          state: { category: "open", name: "Pending in Intake" },
          url: "https://plane.acme.test/acme/projects/p_qm/intake?currentTab=open&inboxIssueId=i_8",
          labels: [{ name: "bug", color: "#ff0000" }],
          assignees: [],
          author: null,
          unavailableFields: ["author", "assignees"],
        }),
        expect.objectContaining({
          key: "QM-4",
          intakeStatus: "pending",
          unavailableFields: ["author", "assignees", "labels"],
        }),
        expect.objectContaining({ key: "QM-3", author: null, labels: [], assignees: [] }),
      ]);
      expect(all.items[2]?.unavailableFields).toBeUndefined();

      // A full slice stops where it is and hands back where to carry on.
      const first = yield* api.listIntake({ ...listInput, limit: 1 });
      expect(first).toMatchObject({ items: [{ key: "QM-8" }], nextCursor: "100:1:0" });
      const second = yield* api.listIntake({ ...listInput, limit: 1, cursor: first.nextCursor! });
      // Two entries on one page: the slice stops after the first and resumes at the next row.
      expect(second).toMatchObject({ items: [{ key: "QM-4" }], nextCursor: "100:1:0#3" });
      const third = yield* api.listIntake({ ...listInput, limit: 1, cursor: second.nextCursor! });
      expect(third).toMatchObject({ items: [{ key: "QM-3" }], nextCursor: null });
      expect(third.items).toHaveLength(1);
      // A row the cursor cannot name starts the page from its top rather than failing.
      const odd = yield* api.listIntake({ ...listInput, limit: 1, cursor: "100:1:0#-1" });
      expect(odd).toMatchObject({ items: [{ key: "QM-4" }], nextCursor: "100:1:0#3" });

      const found = yield* api.listIntake({ ...listInput, query: "intake" });
      expect(found.items.map((item) => item.key)).toEqual(["QM-4"]);

      requests.length = 0;
      expect(yield* api.listIntake({ ...listInput, state: "closed" })).toEqual({
        items: [],
        nextCursor: null,
      });
      const narrowed = yield* api.listIntake({ ...listInput, labels: ["bug"] }).pipe(Effect.flip);
      expect(narrowed.reason).toBe("failed");
      expect(requests).toEqual([]);
    }),
  );

  it.effect("reads what blocks a work item and what it blocks with its detail", () =>
    Effect.gen(function* () {
      const AI = { id: "p_ai", identifier: "AI", name: "Life admin" };
      const ref = (id: string, projectId = QM.id) => ({ project_id: projectId, issue_id: id });
      const crowd = Array.from({ length: 9 }, (_, index) => ref(`i_${30 + index}`));
      let relations: () => unknown = () => ({
        blocked_by: [ref("i_5"), ref("i_ai3", AI.id), ref("i_hidden", "p_hidden")],
        blocking: [ref("i_20"), ...crowd],
        relates_to: [ref("i_99")],
      });
      const related: Record<string, unknown> = {
        [`${QM.id}/i_5`]: item(5, { state: STARTED }),
        [`${AI.id}/i_ai3`]: { ...item(3, { state: DONE }), id: "i_ai3", project: AI.id },
        [`${QM.id}/i_20`]: item(20, { state: BACKLOG }),
      };
      for (const each of crowd) {
        const sequence = Number(each.issue_id.slice(2));
        related[`${QM.id}/${each.issue_id}`] = item(sequence);
      }
      const { tracker, requests } = fakePlane({
        "GET /api/v1/users/me/": () => JULIUS,
        [`GET ${WS}/projects/`]: () => page([QM, AI]),
        [`GET ${WS}/work-items/QM-10/`]: () => item(10),
        [`GET ${WS}/projects/p_qm/work-items/i_10/comments/`]: () => page([]),
        [`GET ${WS}/projects/p_qm/states/`]: () => page([STARTED]),
        [`GET ${WS}/projects/p_qm/work-items/i_10/activities/`]: () => page([]),
        [`GET ${WS}/projects/p_qm/work-items/i_10/relations/`]: () => relations(),
        ...Object.fromEntries(
          Object.keys(related).map((path) => {
            const [projectId, id] = path.split("/");
            return [
              `GET ${WS}/projects/${projectId}/work-items/${id}/`,
              ({ query }: Seen) => {
                expect(query.get("expand")).toBe("state");
                return related[path];
              },
            ];
          }),
        ),
      });
      const api = yield* tracker;
      // A plain detail (sidebar status, hover, prefetch) reads no relations.
      const plain = yield* api.getIssue({ ...target, key: "QM-10" });
      expect("blockers" in plain).toBe(false);
      expect(requests.some((request) => request.path.includes("/relations/"))).toBe(false);

      const detail = yield* api.getIssue({ ...target, key: "QM-10", blockers: true });
      expect(detail.blockers?.blockedBy).toEqual([
        { itemId: "i_5", key: "QM-5", title: "Item 5", stateGroup: "started" },
        { itemId: "i_ai3", key: "AI-3", title: "Item 3", stateGroup: "completed" },
        // In a project this account cannot see: Plane answers 404, so only the id is known.
        { itemId: "i_hidden", key: null, title: null },
      ]);
      expect(detail.blockers?.blocking.slice(0, 2)).toEqual([
        { itemId: "i_20", key: "QM-20", title: "Item 20", stateGroup: "backlog" },
        { itemId: "i_30", key: "QM-30", title: "Item 30", stateGroup: "started" },
      ]);
      // Only the first eight related items are read by name; the rest keep their ids.
      expect(detail.blockers?.blocking.at(-1)).toEqual({ itemId: "i_38", key: null, title: null });
      const lookups = requests.filter((request) =>
        /\/work-items\/i_(?!10\/)[^/]+\/$/u.test(request.path),
      );
      expect(lookups).toHaveLength(8);

      // A relation list Plane does not answer leaves blockers unavailable, not empty.
      relations = () => Response.json({ error: "Boom" }, { status: 500 });
      const without = yield* api.getIssue({ ...target, key: "QM-10", blockers: true });
      expect(without.key).toBe("QM-10");
      expect("blockers" in without).toBe(false);
    }),
  );

  it.effect("reports Plane's rate limit with when to try again", () =>
    Effect.gen(function* () {
      const { tracker } = fakePlane({
        [`GET ${WS}/work-items/QM-1/`]: () =>
          new Response("{}", { status: 429, headers: { "x-ratelimit-reset": "1796346824" } }),
      });
      const api = yield* tracker;
      const error = yield* api.getIssueLink({ ...target, key: "QM-1" }).pipe(Effect.flip);
      expect(error.reason).toBe("rate-limited");
      expect(error.retryAt).toBe(1796346824 * 1_000);
    }),
  );

  it.effect("says when Cloudflare Access turned the request away", () =>
    Effect.gen(function* () {
      const { tracker } = fakePlane({
        [`GET ${WS}/work-items/QM-1/`]: () =>
          new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }),
      });
      const api = yield* tracker;
      const error = yield* api.getIssueLink({ ...target, key: "QM-1" }).pipe(Effect.flip);
      expect(error.reason).toBe("unauthenticated");
      expect(error.detail).toContain("Cloudflare Access");
    }),
  );

  it.effect("writes comments, states and new work items to the bound project only", () =>
    Effect.gen(function* () {
      const writes: Array<{ path: string; body: unknown }> = [];
      const { tracker } = fakePlane({
        [`GET ${WS}/projects/`]: () => page([QM]),
        [`GET ${WS}/work-items/QM-7/`]: () => item(7),
        [`GET ${WS}/projects/p_qm/states/`]: () => page([BACKLOG, STARTED, DONE]),
        [`GET ${WS}/projects/p_qm/labels/`]: () => page([BUG]),
        [`GET ${WS}/members/`]: () => [JULIUS, THEO],
        [`POST ${WS}/projects/p_qm/work-items/i_7/comments/`]: ({ path, body }) => {
          writes.push({ path, body });
          return { id: "c2" };
        },
        [`PATCH ${WS}/projects/p_qm/work-items/i_7/`]: ({ path, body }) => {
          writes.push({ path, body });
          return item(7);
        },
        [`POST ${WS}/projects/p_qm/work-items/`]: ({ path, body }) => {
          writes.push({ path, body });
          return item(446);
        },
      });
      const api = yield* tracker;
      yield* api.comment({ ...target, key: "QM-7", body: "Looks **good**" });
      yield* api.setState({ ...target, key: "QM-7", state: "Done" });
      const created = yield* api.create({
        ...target,
        title: "New",
        body: "- [ ] step",
        labels: ["bug"],
        assignees: ["theo@acme.test"],
      });
      expect(created).toEqual({
        key: "QM-446",
        displayKey: "QM-446",
        url: "https://plane.acme.test/acme/browse/QM-446/",
      });
      expect(writes).toEqual([
        {
          path: `${WS}/projects/p_qm/work-items/i_7/comments/`,
          body: { comment_html: "<p>Looks <strong>good</strong></p>" },
        },
        { path: `${WS}/projects/p_qm/work-items/i_7/`, body: { state: "s_done" } },
        {
          path: `${WS}/projects/p_qm/work-items/`,
          body: {
            name: "New",
            description_html:
              '<ul data-type="taskList">\n<li data-type="taskItem" data-checked="false"> step</li>\n</ul>',
            labels: ["l_bug"],
            assignees: ["u_theo"],
          },
        },
      ]);

      const foreign = yield* api.comment({ ...target, key: "AI-7", body: "x" }).pipe(Effect.flip);
      expect(foreign.detail).toContain("does not belong to Plane project QM");
      const unknownState = yield* api
        .setState({ ...target, key: "QM-7", state: "Shipped" })
        .pipe(Effect.flip);
      expect(unknownState.reason).toBe("failed");
      expect(writes).toHaveLength(3);
    }),
  );

  it.effect("refuses to rewrite a description that holds what markdown cannot keep", () =>
    Effect.gen(function* () {
      let patched = false;
      const { tracker } = fakePlane({
        [`GET ${WS}/projects/`]: () => page([QM]),
        [`GET ${WS}/work-items/QM-7/`]: () =>
          item(7, {
            // Markdown has no subscript or superscript; a rewrite would read H2O and x2.
            description_html: "<p>H<sub>2</sub>O and x<sup>2</sup></p>",
          }),
        [`PATCH ${WS}/projects/p_qm/work-items/i_7/`]: () => {
          patched = true;
          return item(7);
        },
      });
      const api = yield* tracker;
      const error = yield* api
        .update({ ...target, key: "QM-7", body: "See you" })
        .pipe(Effect.flip);
      expect(error.detail).toContain("Edit it in Plane");
      expect(patched).toBe(false);
      yield* api.update({ ...target, key: "QM-7", title: "Renamed" });
      expect(patched).toBe(true);
    }),
  );
});

const SCHEDULED = state("s_scheduled", "Scheduled", "backlog", 16000);
const INTAKE_ENTRY = `${WS}/projects/p_qm/intake-issues/i_549/`;
const PROPOSED_ITEM = `${WS}/projects/p_qm/work-items/i_549/`;

/**
 * QM-549 as Plane CE v1.5.0 decides it: a project admin's PATCH moves the entry, and accepting puts
 * its item in the default state; a member's answers 200 and changes no status. The work-item lookup
 * hides an item in triage, while its PATCH does not.
 */
function intakeSite(
  role: "admin" | "member" = "admin",
  hold?: (seen: Seen) => Effect.Effect<void>,
) {
  const site = {
    status: -2,
    duplicateTo: null as string | null,
    state: TRIAGE as typeof TRIAGE,
    due: null as string | null,
  };
  const states = [BACKLOG, SCHEDULED, STARTED, DONE];
  const entry = () => ({
    id: "in_549",
    status: site.status,
    issue: "i_549",
    duplicate_to: site.duplicateTo,
    issue_detail: { id: "i_549", name: "Pending idea", sequence_id: 549 },
  });
  const proposed = () =>
    site.state === TRIAGE
      ? Response.json({ error: "The requested resource does not exist." }, { status: 404 })
      : item(549, { state: site.state.id, target_date: site.due });
  const decide = ({ body }: Pick<Seen, "body">) => {
    const sent = body as { status?: number; duplicate_to?: string };
    if (role === "admin") {
      site.status = sent.status ?? site.status;
      site.duplicateTo = sent.duplicate_to ?? site.duplicateTo;
      if (sent.status === 1) site.state = BACKLOG;
    }
    return entry();
  };
  const move = ({ body }: Pick<Seen, "body">) => {
    const sent = body as { state?: string; target_date?: string };
    site.state = states.find((candidate) => candidate.id === sent.state) ?? site.state;
    site.due = sent.target_date ?? site.due;
    return proposed();
  };
  const answers: Record<string, (seen: Seen) => unknown> = {
    [`GET ${WS}/projects/`]: () => page([QM]),
    [`GET ${WS}/projects/p_qm/states/`]: () => page(states),
    [`GET ${WS}/work-items/QM-7/`]: () => item(7),
    [`GET ${INTAKE_ENTRY}`]: entry,
    [`PATCH ${INTAKE_ENTRY}`]: decide,
    [`GET ${PROPOSED_ITEM}`]: proposed,
    [`PATCH ${PROPOSED_ITEM}`]: move,
  };
  const { tracker, requests } = fakePlane(answers, STORED, hold);
  const writes = () =>
    requests.flatMap(({ method, path, body }) => (method === "GET" ? [] : [{ path, body }]));
  return { site, answers, tracker, writes, decide, move };
}

const pendingEntry = { ...target, key: "QM-549", itemId: "i_549" };
const ACCEPTED = { path: INTAKE_ENTRY, body: { status: 1 } };

describe("deciding a pending Intake entry (QM-637)", () => {
  it.effect("accepts into the chosen state, moving the item only once it is accepted", () =>
    Effect.gen(function* () {
      const scheduled = intakeSite();
      yield* (yield* scheduled.tracker).decideIntake({
        ...pendingEntry,
        resolution: { decision: "accept", state: "Scheduled", due: "2027-01-15" },
      });
      expect(scheduled.site).toMatchObject({ status: 1, state: SCHEDULED, due: "2027-01-15" });
      expect(scheduled.writes()).toEqual([
        ACCEPTED,
        { path: PROPOSED_ITEM, body: { state: "s_scheduled", target_date: "2027-01-15" } },
      ]);

      // Accepting already puts it in the project's default state.
      const backlog = intakeSite();
      yield* (yield* backlog.tracker).decideIntake({
        ...pendingEntry,
        resolution: { decision: "accept", state: "Backlog" },
      });
      expect(backlog.site).toMatchObject({ status: 1, state: BACKLOG });
      expect(backlog.writes()).toEqual([ACCEPTED]);
    }),
  );

  it.effect("declines, and records which work item a duplicate repeats", () =>
    Effect.gen(function* () {
      const declined = intakeSite();
      yield* (yield* declined.tracker).decideIntake({
        ...pendingEntry,
        resolution: { decision: "decline" },
      });
      expect(declined.site.status).toBe(-1);
      expect(declined.writes()).toEqual([{ path: INTAKE_ENTRY, body: { status: -1 } }]);

      const duplicate = intakeSite();
      yield* (yield* duplicate.tracker).decideIntake({
        ...pendingEntry,
        resolution: { decision: "duplicate", target: "qm-7" },
      });
      expect(duplicate.site).toMatchObject({ status: 2, duplicateTo: "i_7" });
      expect(duplicate.writes()).toHaveLength(1);

      // Plane keeps the status and drops the link: decided, but not as asked.
      const unlinked = intakeSite();
      unlinked.answers[`PATCH ${INTAKE_ENTRY}`] = () => unlinked.decide({ body: { status: 2 } });
      const error = yield* (yield* unlinked.tracker)
        .decideIntake({ ...pendingEntry, resolution: { decision: "duplicate", target: "QM-7" } })
        .pipe(Effect.flip);
      expect(error.detail).toContain("did not keep QM-7");
      expect(unlinked.writes()).toHaveLength(1);
    }),
  );

  it.effect("reports a member's ignored decision and leaves the proposal in triage", () =>
    Effect.gen(function* () {
      const { site, tracker, writes } = intakeSite("member");
      const error = yield* (yield* tracker)
        .decideIntake({
          ...pendingEntry,
          resolution: { decision: "accept", state: "In Progress" },
        })
        .pipe(Effect.flip);
      expect(error.detail).toContain("still pending");
      expect(error.detail).toContain("project admin");
      expect(site).toMatchObject({ status: -2, state: TRIAGE });
      expect(writes()).toEqual([ACCEPTED]);
    }),
  );

  it.effect("writes nothing for a stale, mistaken or incomplete decision", () =>
    Effect.gen(function* () {
      const { site, tracker, writes } = intakeSite();
      const api = yield* tracker;
      const accept = { decision: "accept", state: "Backlog" } as const;
      const refused = (input: Partial<Parameters<typeof api.decideIntake>[0]>) =>
        api.decideIntake({ ...pendingEntry, resolution: accept, ...input }).pipe(
          Effect.flip,
          Effect.map((error) => error.detail),
        );

      expect(yield* refused({ scope: "AI" })).toContain("does not belong to Plane project AI");
      // The item the panel showed is not the one this key names now.
      expect(yield* refused({ key: "QM-550" })).toContain("is not the proposal");
      yield* refused({ itemId: "i_550" });
      const into = (state: string, due?: string) =>
        refused({ resolution: { decision: "accept", state, due } });
      expect(yield* into("Shipped")).toContain('no state "Shipped"');
      expect(yield* into("Scheduled")).toContain("needs a date");
      expect(yield* into("Scheduled", "2027-02-30")).toContain("not a calendar date");
      const repeats = (key: string) =>
        refused({ resolution: { decision: "duplicate", target: key } });
      expect(yield* repeats("AI-7")).toContain("does not belong to Plane project QM");
      // Plane's work-item lookup knows neither an unknown key nor a pending one, itself included.
      yield* repeats("QM-8");
      yield* repeats("QM-549");

      site.status = -1;
      expect(yield* refused({})).toContain("already declined");
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("says an entry was accepted when moving it failed, and never decides it twice", () =>
    Effect.gen(function* () {
      const { site, answers, tracker, writes } = intakeSite();
      answers[`PATCH ${PROPOSED_ITEM}`] = () =>
        Response.json({ error: "State is not valid" }, { status: 400 });
      const api = yield* tracker;
      const decide = api
        .decideIntake({
          ...pendingEntry,
          resolution: { decision: "accept", state: "Scheduled", due: "2027-01-15" },
        })
        .pipe(Effect.flip);
      const partial = yield* decide;
      expect(partial.reason).toBe("failed");
      expect(partial.detail).toContain("QM-549 was accepted");
      expect(partial.detail).toContain("Scheduled");
      expect(partial.detail).toContain("State is not valid");
      expect(site).toMatchObject({ status: 1, state: BACKLOG });
      expect(writes()).toHaveLength(2);

      expect((yield* decide).detail).toContain("already accepted");
      expect(writes()).toHaveLength(2);

      // Plane answers 200 to the move and keeps the state without the date.
      const undated = intakeSite();
      undated.answers[`PATCH ${PROPOSED_ITEM}`] = () =>
        undated.move({ body: { state: "s_scheduled" } });
      const dropped = yield* (yield* undated.tracker)
        .decideIntake({
          ...pendingEntry,
          resolution: { decision: "accept", state: "Scheduled", due: "2027-01-15" },
        })
        .pipe(Effect.flip);
      expect(dropped.detail).toContain("QM-549 was accepted");
      expect(dropped.detail).toContain("Scheduled, due 2027-01-15 could not be confirmed");
      expect(undated.site).toMatchObject({ status: 1, state: SCHEDULED, due: null });
      expect(undated.writes()).toHaveLength(2);
    }),
  );

  it.effect("reads back a decision whose reply was lost instead of sending it again", () =>
    Effect.gen(function* () {
      const lost = (apply: (seen: Seen) => unknown) => (seen: Seen) => {
        apply(seen);
        return new Response("<html>Bad gateway</html>", { status: 502 });
      };
      const landed = intakeSite();
      landed.answers[`PATCH ${INTAKE_ENTRY}`] = lost(landed.decide);
      landed.answers[`PATCH ${PROPOSED_ITEM}`] = lost(landed.move);
      yield* (yield* landed.tracker).decideIntake({
        ...pendingEntry,
        resolution: { decision: "accept", state: "In Progress" },
      });
      expect(landed.site).toMatchObject({ status: 1, state: STARTED });
      expect(landed.writes()).toHaveLength(2);

      // Nothing can be read back: neither done nor safe to repeat.
      const unknown = intakeSite();
      unknown.answers[`PATCH ${INTAKE_ENTRY}`] = (seen) => {
        unknown.answers[`GET ${INTAKE_ENTRY}`] = () => new Response("", { status: 502 });
        return lost(unknown.decide)(seen);
      };
      const error = yield* (yield* unknown.tracker)
        .decideIntake({ ...pendingEntry, resolution: { decision: "decline" } })
        .pipe(Effect.flip);
      expect(error.detail).toContain("could not be confirmed");
      expect(unknown.writes()).toHaveLength(1);
    }),
  );

  it.effect("finishes a decision its client left, and refuses one made meanwhile", () =>
    Effect.gen(function* () {
      const arrived = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { site, tracker, writes } = intakeSite("admin", ({ method, path }) =>
        method === "PATCH" && path === INTAKE_ENTRY
          ? Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release)))
          : Effect.void,
      );
      const api = yield* tracker;
      const first = yield* Effect.forkChild(
        api.decideIntake({
          ...pendingEntry,
          resolution: { decision: "accept", state: "In Progress" },
        }),
      );
      yield* Deferred.await(arrived);
      const leaving = yield* Effect.forkChild(Fiber.interrupt(first), { startImmediately: true });
      const second = yield* Effect.forkChild(
        api
          .decideIntake({ ...pendingEntry, resolution: { decision: "decline" } })
          .pipe(Effect.flip),
        { startImmediately: true },
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(leaving);
      expect((yield* Fiber.join(second)).detail).toContain("already accepted");
      expect(site).toMatchObject({ status: 1, state: STARTED });
      expect(writes()).toEqual([ACCEPTED, { path: PROPOSED_ITEM, body: { state: "s_started" } }]);
    }),
  );
});

const PROPOSAL_COMMENTS = `${PROPOSED_ITEM}comments/`;

describe("commenting on a pending Intake entry (QM-637)", () => {
  const post = { ...target, key: "QM-549", body: "Why **now**?", intakeItemId: "i_549" };

  it.effect("posts only to the proposal that was shown, while it is still pending", () =>
    Effect.gen(function* () {
      const { site, answers, tracker, writes } = intakeSite();
      answers[`POST ${PROPOSAL_COMMENTS}`] = () => ({ id: "c_1" });
      const api = yield* tracker;
      yield* api.comment(post);
      const posted = [
        { path: PROPOSAL_COMMENTS, body: { comment_html: "<p>Why <strong>now</strong>?</p>" } },
      ];
      expect(writes()).toEqual(posted);

      // The key names an ordinary item now, as after the project was bound to another workspace.
      const replacement = `${WS}/projects/p_qm/work-items/i_other/comments/`;
      answers[`GET ${WS}/work-items/QM-549/`] = () => item(549, { id: "i_other" });
      answers[`POST ${replacement}`] = () => ({ id: "c_2" });
      const refused = (input: Partial<typeof post>) =>
        api.comment({ ...post, ...input }).pipe(Effect.flip);
      // The shown proposal is not in this workspace.
      expect((yield* refused({ intakeItemId: "i_gone" })).reason).toBe("not-found");
      // It is, under another key.
      expect(yield* refused({ key: "QM-550" })).toMatchObject({
        reason: "not-found",
        detail: expect.stringContaining("is not the proposal"),
      });
      expect((yield* refused({ scope: "AI" })).detail).toContain(
        "does not belong to Plane project AI",
      );
      site.status = 1;
      expect(yield* refused({})).toMatchObject({
        reason: "not-found",
        detail: expect.stringContaining("already accepted"),
      });
      expect(writes()).toEqual(posted);
    }),
  );

  it.effect("says a comment may be posted unless Plane refused it", () =>
    Effect.gen(function* () {
      const { answers, tracker, writes } = intakeSite();
      const api = yield* tracker;
      const failure = (reply: () => Response) => {
        answers[`POST ${PROPOSAL_COMMENTS}`] = reply;
        return api.comment(post).pipe(
          Effect.flip,
          Effect.map((error) => error.detail),
        );
      };
      for (const lost of [
        () => new Response("<html>Bad gateway</html>", { status: 502 }),
        () => new Response("cut off", { status: 201 }),
      ]) {
        expect(yield* failure(lost)).toContain("may have been posted");
      }
      const denied = yield* failure(() =>
        Response.json({ error: "You cannot comment." }, { status: 403 }),
      );
      expect(denied).toBe("You cannot comment.");
      // Each was sent once.
      expect(writes()).toHaveLength(3);
    }),
  );
});
