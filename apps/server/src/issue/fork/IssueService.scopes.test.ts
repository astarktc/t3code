// Harness copied from ../IssueService.test.ts (upstream's), cut to what a listing needs.
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueTrackerProjectBinding } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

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
