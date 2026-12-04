import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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

/** Answers each request by `METHOD /path`, the way the site would. */
function fakePlane(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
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
              "create" | "comment" | "update" | "setState" | "getIssueLink" | "listCandidates"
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
          expect(query.get("expand")).toBe("state,labels,assignees,created_by");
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

  it.effect("reads a work item with its comments and its project's workflow", () =>
    Effect.gen(function* () {
      const { tracker } = fakePlane({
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
      });
      const api = yield* tracker;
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
