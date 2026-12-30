// Harness copied from ../IssueService.test.ts (upstream's), cut to what a listing needs.
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";
import * as PlaneDriver from "@t3tools/issue-tracker-plane/server/driver";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  IssueTrackerError,
  type StandaloneIssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  IssueTrackerAccount,
  IssueTrackerHost,
} from "@t3tools/source-control-core/server/IssueTrackerHost";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import * as IssueTrackerBindings from "../../persistence/IssueTrackerBindings.ts";
import IssueTrackerBindingsMigration from "../../persistence/Migrations/097_IssueTrackerBindings.ts";
import IssueTrackerAdditionalScopesMigration from "../../persistence/Migrations/103_IssueTrackerAdditionalScopes.ts";
import IssueTrackerAccountsMigration from "../../persistence/Migrations/109_IssueTrackerAccounts.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as IssueService from "../IssueService.ts";
import * as IssueTrackerRegistry from "../IssueTrackerRegistry.ts";

const PLANE = IssueTrackerKind.make("plane");

const summary = (key: string): TrackerIssueSummary => ({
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
});

function planeTracker(listed: string[], intake = true): StandaloneIssueTrackerApi {
  const unexpected = () => Effect.die(new Error("not part of a listing"));
  return {
    kind: PLANE,
    capabilities: {
      create: false,
      edit: false,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: false,
      events: false,
      search: false,
    },
    getViewer: () => Effect.succeed("julius"),
    listIssues: (input) =>
      Effect.sync(() => {
        listed.push(input.scope);
        return { items: [summary(`${input.scope}-1`)], nextCursor: null };
      }),
    ...(intake
      ? {
          listIntake: (input: { readonly scope: string }) =>
            Effect.sync(() => {
              listed.push(`intake ${input.scope}`);
              return {
                items: [{ ...summary(`${input.scope}-2`), intakeStatus: "pending" as const }],
                nextCursor: null,
              };
            }),
        }
      : {}),
    getIssue: (input) =>
      Effect.sync(() => {
        listed.push(`detail ${input.key}${input.blockers === true ? " +blockers" : ""}`);
        return {
          ...summary(input.key),
          body: "",
          viewer: null,
          viewerPermissions: {
            setState: true,
            comment: true,
            edit: true,
            labels: true,
            assignees: true,
          },
          states: [],
          comments: [],
          commentsCursor: null,
          events: [],
          linkedPullRequests: [],
          ...(input.blockers === true ? { blockers: { blockedBy: [], blocking: [] } } : {}),
        };
      }),
    getComments: unexpected,
    comment: (input) =>
      Effect.sync(() => {
        listed.push(`comment ${input.key}`);
      }),
    update: unexpected,
    setState: unexpected,
    standalone: {
      tracker: PLANE,
      displayName: "Plane",
      host: "plane",
      scopeNoun: "project",
      credential: { label: "API key", helpUrl: null },
    },
    parseIssueUrl: () => null,
    probeCredential: () => Effect.succeed({ account: "julius", scopes: [] }),
  };
}

const shell = (id: string): OrchestrationProjectShell => ({
  id: id as ProjectId,
  title: id,
  workspaceRoot: `/w/${id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
});

const unexpected = (name: string) => () => Effect.die(new Error(`Unexpected call to ${name}`));

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly tracker: StandaloneIssueTrackerApi;
  readonly bindings: Record<string, IssueTrackerProjectBinding>;
}) {
  return Effect.gen(function* () {
    const bindingsLayer = Layer.effect(
      IssueTrackerBindings.IssueTrackerBindingsRepository,
      Effect.gen(function* () {
        yield* IssueTrackerBindingsMigration;
        yield* IssueTrackerAdditionalScopesMigration;
        yield* IssueTrackerAccountsMigration;
        const repo = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        for (const [id, binding] of Object.entries(input.bindings)) {
          yield* repo.set({
            projectId: id as ProjectId,
            binding,
            updatedAt: "2026-07-01T00:00:00Z",
          });
        }
        return repo;
      }),
    ).pipe(
      Layer.provide(IssueTrackerBindings.layer),
      Layer.provide(NodeSqliteClient.layer({ filename: ":memory:" })),
    );
    const projects = Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        create: unexpected("create"),
        bootstrap: unexpected("bootstrap"),
        update: unexpected("update"),
        finishClone: unexpected("finishClone"),
        delete: unexpected("delete"),
        getById: unexpected("getById"),
        getByWorkspaceRoot: unexpected("getByWorkspaceRoot"),
        workspaceScanDirectory: unexpected("workspaceScanDirectory"),
        snapshot: Effect.die(new Error("Unexpected call to snapshot")),
        listPage: unexpected("listPage"),
        getShell: (projectId) =>
          Effect.succeed(Option.fromNullishOr(input.projects.find((p) => p.id === projectId))),
        listShells: () => Effect.succeed(input.projects),
        topologyRevision: Effect.die(new Error("Unexpected call to topologyRevision")),
      }),
    );
    const serviceLayer = IssueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          bindingsLayer,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([input.tracker]),
          ),
          projects,
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            RepositoryIdentityResolver.RepositoryIdentityResolver.of({
              resolve: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    );
    const services = yield* Layer.build(serviceLayer);
    return Context.get(services, IssueService.IssueService);
  });
}

describe("IssueService listing scopes (QM-564)", () => {
  it.effect("reads only the named scopes among those the project's binding already reads", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const service = yield* makeService({
        projects: [shell("qm"), shell("work")],
        tracker: planeTracker(listed),
        bindings: {
          qm: { tracker: PLANE, scope: "QM", additionalScopes: ["AI", "LAB"] },
          work: { tracker: PLANE, scope: "WORK" },
        },
      });
      const qm = "qm" as ProjectId;

      // Unnamed, the project's binding reads every scope it binds: the mixed answer Home saw.
      const mixed = yield* service.list({ state: "all", projectId: qm });
      expect(listed.toSorted()).toEqual(["AI", "LAB", "QM"]);
      expect(mixed.entries.map((entry) => entry.scope).toSorted()).toEqual(["AI", "LAB", "QM"]);

      listed.length = 0;
      const narrowed = yield* service.list({ state: "all", projectId: qm, scopes: ["qm"] });
      expect(listed).toEqual(["QM"]);
      expect(narrowed.entries.map((entry) => entry.key)).toEqual(["QM-1"]);
      expect(narrowed.scopes?.map((ref) => ref.scope)).toEqual(["QM"]);
      expect(narrowed.nextCursors).toEqual({});

      // A scope bound to another project, or to none, is never read through this one.
      listed.length = 0;
      const foreign = yield* service.list({
        state: "all",
        projectId: qm,
        scopes: ["WORK", "SECRET"],
      });
      expect(listed).toEqual([]);
      expect(foreign.entries).toEqual([]);
      expect(foreign.scopes).toEqual([]);

      // Intake lists entries instead of work items, through the same bound scopes.
      listed.length = 0;
      const intake = yield* service.list({
        state: "open",
        projectId: qm,
        scopes: ["QM"],
        intake: "pending",
      });
      expect(listed).toEqual(["intake QM"]);
      expect(intake.entries).toEqual([
        expect.objectContaining({ key: "QM-2", scope: "QM", intakeStatus: "pending" }),
      ]);

      // Across projects it still narrows to bound scopes only.
      listed.length = 0;
      yield* service.list({ state: "all", scopes: ["LAB", "WORK"] });
      expect(listed.toSorted()).toEqual(["LAB", "WORK"]);
    }),
  );

  it.effect("leaves out the scopes of a tracker with no Intake", () =>
    Effect.gen(function* () {
      const listed: string[] = [];
      const service = yield* makeService({
        projects: [shell("qm")],
        tracker: planeTracker(listed, false),
        bindings: { qm: { tracker: PLANE, scope: "QM" } },
      });
      const result = yield* service.list({ state: "open", intake: "pending" });
      expect(listed).toEqual([]);
      expect(result.entries).toEqual([]);
      expect(result.scopes).toEqual([]);
    }),
  );

  it.effect(
    "caches a detail read with blockers apart from a plain one, and drops both on a write",
    () =>
      Effect.gen(function* () {
        const listed: string[] = [];
        const service = yield* makeService({
          projects: [shell("qm")],
          tracker: planeTracker(listed),
          bindings: { qm: { tracker: PLANE, scope: "QM" } },
        });
        const ref = { projectId: "qm" as ProjectId, tracker: PLANE, scope: "QM", key: "QM-1" };
        const plain = yield* service.detail(ref);
        const enriched = yield* service.detail({ ...ref, blockers: true });
        expect("blockers" in plain).toBe(false);
        expect(enriched.blockers).toEqual({ blockedBy: [], blocking: [] });
        // Within the cache's life each kind is answered from its own entry.
        yield* service.detail(ref);
        yield* service.detail({ ...ref, blockers: true });
        expect(listed).toEqual(["detail QM-1", "detail QM-1 +blockers"]);

        yield* service.comment({ ...ref, body: "seen" });
        yield* service.detail(ref);
        yield* service.detail({ ...ref, blockers: true });
        expect(listed.slice(2)).toEqual(["comment QM-1", "detail QM-1", "detail QM-1 +blockers"]);
      }),
  );
});

describe("IssueService Intake decisions (QM-637)", () => {
  it.effect("hands the tracker which proposal a comment was written on", () =>
    Effect.gen(function* () {
      const commented: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [shell("qm")],
        tracker: {
          ...planeTracker([]),
          comment: (input) =>
            Effect.sync(() => {
              commented.push(input.intakeItemId);
            }),
        },
        bindings: { qm: { tracker: PLANE, scope: "QM" } },
      });
      const ref = { projectId: "qm" as ProjectId, tracker: PLANE, scope: "QM", key: "QM-2" };
      yield* service.comment({ ...ref, body: "seen", intakeItemId: "i_2" });
      yield* service.comment({ ...ref, body: "seen" });
      expect(commented).toEqual(["i_2", undefined]);
    }),
  );

  // The real driver: a client offers a comment again only when the error it gets carries a reason.
  it.effect("tells a comment Plane forbids from one it may have kept", () =>
    Effect.gen(function* () {
      const forbidden = () => Response.json({ error: "You cannot comment." }, { status: 403 });
      const entryPath = "/projects/p_qm/intake-issues/i_2/";
      const answers: Record<string, () => Response> = {
        "GET /projects/": () =>
          Response.json({ results: [{ id: "p_qm", identifier: "QM", name: "Quartermaster" }] }),
        [`GET ${entryPath}`]: () =>
          Response.json({
            id: "in_2",
            status: -2,
            issue: "i_2",
            issue_detail: { id: "i_2", name: "Idea", sequence_id: 2 },
          }),
      };
      const posts: string[] = [];
      const tracker = yield* PlaneDriver.make.pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const path = new URL(request.url).pathname.replace("/api/v1/workspaces/acme", "");
              if (request.method === "POST") posts.push(path);
              const answer = answers[`${request.method} ${path}`];
              return HttpClientResponse.fromWeb(
                request,
                answer?.() ?? new Response(null, { status: 404 }),
              );
            }),
          ),
        ),
        Effect.provideService(
          IssueTrackerHost,
          IssueTrackerHost.of({
            credentials: {
              get: () =>
                Effect.succeedSome({
                  token: "plane_api_stored",
                  fields: { site: "plane.acme.test", workspace: "acme" },
                }),
            },
          }),
        ),
      );
      const service = yield* makeService({
        projects: [shell("qm")],
        tracker,
        bindings: { qm: { tracker: PLANE, scope: "QM" } },
      });
      const comment = service
        .comment({
          projectId: "qm" as ProjectId,
          tracker: PLANE,
          scope: "QM",
          key: "QM-2",
          body: "seen",
          intakeItemId: "i_2",
        })
        .pipe(Effect.flip);
      const post = "POST /projects/p_qm/work-items/i_2/comments/";
      const refused = {
        _tag: "IssueOperationError",
        reason: "read-only",
        detail: "You cannot comment.",
      };

      answers[post] = () => new Response("<html>Bad gateway</html>", { status: 502 });
      const lost = yield* comment;
      expect(lost).toMatchObject({ detail: expect.stringContaining("may have been posted") });
      expect(lost).not.toHaveProperty("reason");

      answers[post] = forbidden;
      expect(yield* comment).toMatchObject(refused);
      expect(posts).toHaveLength(2);

      // An account taken off the project is refused on the read before the comment.
      answers[`GET ${entryPath}`] = forbidden;
      expect(yield* comment).toMatchObject(refused);
      expect(posts).toHaveLength(2);
    }),
  );

  it.effect("decides only in the project's own scopes, as the account they are bound with", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      let failure: IssueTrackerError | null = null;
      const tracker: StandaloneIssueTrackerApi = {
        ...planeTracker(calls),
        decideIntake: ({ key, itemId, resolution }) =>
          Effect.gen(function* () {
            const account = yield* IssueTrackerAccount;
            calls.push(`${account} ${key} ${itemId} ${JSON.stringify(resolution)}`);
            if (failure !== null) return yield* failure;
          }),
      };
      const service = yield* makeService({
        projects: [shell("qm")],
        tracker,
        bindings: {
          qm: { tracker: PLANE, scope: "QM", accountId: IssueTrackerAccountId.make("second") },
        },
      });
      const ref = { projectId: "qm" as ProjectId, tracker: PLANE, scope: "QM", key: "QM-2" };
      const entry = { ...ref, itemId: "i_2" };

      const foreign = yield* service
        .decideIntake({ ...entry, scope: "WORK", key: "WORK-2", decision: "decline" })
        .pipe(Effect.flip);
      expect(foreign).toMatchObject({ reason: "read-only" });
      // A decision missing its part is refused before the tracker sees it.
      yield* service.decideIntake({ ...entry, decision: "accept" }).pipe(Effect.flip);
      yield* service.decideIntake({ ...entry, decision: "duplicate" }).pipe(Effect.flip);
      expect(calls).toEqual([]);

      yield* service.detail(ref);
      calls.length = 0;
      failure = new IssueTrackerError({
        tracker: PLANE,
        operation: "decideIntake",
        reason: "failed",
        detail: "QM-2 was accepted, but moving it could not be confirmed.",
      });
      const partial = yield* service
        .decideIntake({ ...entry, decision: "accept", state: "Scheduled", due: "2027-01-15" })
        .pipe(Effect.flip);
      expect(partial).toMatchObject({
        _tag: "IssueOperationError",
        detail: "QM-2 was accepted, but moving it could not be confirmed.",
      });
      // Even a failed decision may have changed the entry, so the next read asks the tracker.
      yield* service.detail(ref);
      expect(calls).toEqual([
        'second QM-2 i_2 {"decision":"accept","state":"Scheduled","due":"2027-01-15"}',
        "detail QM-2",
      ]);
    }),
  );

  it("takes the same grant as moving an issue", () => {
    expect(requiredScopeForRpcMethod(WS_METHODS.issuesDecideIntake)).toBe(
      AuthSourceControlWriteScope,
    );
  });
});
