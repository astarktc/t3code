/**
 * Plane (self-hosted or plane.so) as an issue tracker. A scope is a project identifier (`QM`) and
 * an issue key its work item's (`QM-438`). A state is closed when its group is completed or
 * cancelled. Plane's list API filters nothing, so listings filter the pages they read; it also has
 * no free-text search, mention lookup, permissions read or history the port can use.
 */
import * as Effect from "effect/Effect";
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueState,
  IssueViewerPermissions,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import type {
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  PLANE_HOST,
  PLANE_KEY_PATTERN,
  parsePlaneIssueUrl,
  planeIssueUrl,
  planeWorkspace,
} from "../shared/issueUrl.ts";
import { hasUnwritableContent, htmlToMarkdown, markdownToHtml } from "./html.ts";
import * as PlaneApi from "./PlaneApi.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: PlaneApi.KIND,
  displayName: "Plane",
  // Every Plane site; the one this server reads is part of the saved credential.
  host: PLANE_HOST,
  scopeNoun: "project",
  credential: {
    label: "API key (behind Cloudflare Access: key, Access client id, Access secret)",
    helpUrl: null,
    fields: [
      { key: "site", label: "Site", placeholder: "plane.example.com" },
      { key: "workspace", label: "Workspace slug", placeholder: "my-team" },
    ],
  },
};

/** No reactions, templates, history or search: Plane's public API serves none the port can use. */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: false,
};

/** Plane reports no per-item permissions; a refusal comes back from Plane with its reason. */
const EVERYTHING: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

const COMMENTS_PAGE = 50;
/** Pages a filtered listing reads before handing back what it found and where to carry on. */
const FILTERED_PAGES = 3;
const PAGE = 100;
const CLOSED_GROUPS = new Set(["completed", "cancelled"]);
const GROUP_ORDER = ["backlog", "unstarted", "started", "completed", "cancelled"];

type Expanded<A> = A | string | null | undefined;
const expanded = <A extends object>(value: Expanded<A>): A | null =>
  typeof value === "object" && value !== null ? value : null;

function toActor(user: PlaneApi.PlaneUser): IssueActor {
  const full = [user.first_name, user.last_name]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .join(" ");
  return {
    login: user.display_name?.trim() || user.email?.trim() || user.id,
    name: full || user.display_name?.trim() || null,
    avatarUrl: user.avatar_url?.trim() || null,
  };
}

const actorOf = (user: Expanded<PlaneApi.PlaneUser>) => {
  const found = expanded(user);
  return found === null ? null : toActor(found);
};

const isClosed = (state: PlaneApi.PlaneState) => CLOSED_GROUPS.has(state.group);

function toState(state: PlaneApi.PlaneState): IssueState {
  if (!isClosed(state)) return { category: "open", name: state.name };
  return {
    category: "closed",
    name: state.name,
    closeReason: state.group === "completed" ? "completed" : "not planned",
  };
}

const UNKNOWN_STATE: IssueState = { category: "open", name: "Unknown" };

const sameText = (a: string | null | undefined, b: string) =>
  a != null && a.trim().toLowerCase() === b.trim().toLowerCase();

const matchesUser = (user: PlaneApi.PlaneUser, named: string) =>
  user.id === named ||
  sameText(user.display_name, named) ||
  sameText(user.email, named) ||
  sameText(toActor(user).login, named);

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, PlaneApi.PlaneApi> = Effect.gen(
  function* () {
    const plane = yield* PlaneApi.PlaneApi;

    const issueUrl = (key: string) =>
      Effect.map(plane.site, (site) => planeIssueUrl(site.origin, site.slug, key));

    function toSummary(
      item: PlaneApi.PlaneWorkItem,
      identifier: string,
      site: PlaneApi.PlaneSite,
      commentCount = 0,
    ): TrackerIssueSummary {
      const key = `${identifier}-${item.sequence_id}`;
      const state = expanded(item.state);
      return {
        key,
        displayKey: key,
        title: item.name.trim() || key,
        url: planeIssueUrl(site.origin, site.slug, key),
        author: actorOf(item.created_by),
        state: state === null ? UNKNOWN_STATE : toState(state),
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        closedAt:
          state !== null && isClosed(state) && item.completed_at != null ? item.completed_at : null,
        assignees: (item.assignees ?? []).flatMap((user) => {
          const found = expanded(user);
          return found === null ? [] : [toActor(found)];
        }),
        labels: (item.labels ?? []).flatMap((label) => {
          const found = expanded(label);
          return found === null || !found.name.trim()
            ? []
            : [{ name: found.name, color: found.color ?? null }];
        }),
        commentCount,
      };
    }

    const toComment = (comment: PlaneApi.PlaneComment): IssueComment => ({
      id: comment.id,
      author: actorOf(comment.actor),
      body: htmlToMarkdown(comment.comment_html),
      createdAt: comment.created_at,
      // Plane has no address for one comment.
      url: null,
    });

    const notFound = (operation: string) =>
      PlaneApi.fail(
        operation,
        "not-found",
        "Plane has no work item by that key, or this account cannot see it.",
      );

    const requireKey = (operation: string, key: string) => {
      const trimmed = key.trim().toUpperCase();
      const match = PLANE_KEY_PATTERN.exec(trimmed);
      return match === null
        ? Effect.fail(notFound(operation))
        : Effect.succeed({ key: trimmed, identifier: match[1]! });
    };

    /** The work item a write names, refused unless it is one of the bound project's. */
    const requireProjectItem = Effect.fn("PlaneIssueTracker.requireProjectItem")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
    ) {
      const { key, identifier } = yield* requireKey(operation, input.key);
      const scope = input.scope.trim().toUpperCase();
      if (identifier !== scope) {
        return yield* PlaneApi.fail(
          operation,
          "failed",
          `${key} does not belong to Plane project ${scope}.`,
        );
      }
      const project = yield* plane.project(scope);
      const item = yield* plane.workItem(key, ["id", "project", "name", "sequence_id"]);
      return { key, project, item };
    });

    const stateIds = Effect.fn("PlaneIssueTracker.stateIds")(function* (projectId: string) {
      const states = yield* plane.states(projectId);
      // Triage states belong to Plane's intake, not the workflow a work item moves along.
      return states
        .filter((state) => state.is_triage !== true)
        .toSorted((a, b) => {
          const group = GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
          return group !== 0 ? group : (a.sequence ?? 0) - (b.sequence ?? 0);
        });
    });

    const labelIds = Effect.fn("PlaneIssueTracker.labelIds")(function* (
      operation: string,
      projectId: string,
      names: ReadonlyArray<string>,
    ) {
      if (names.length === 0) return [];
      const { labels } = yield* plane.labels(projectId);
      return yield* Effect.forEach(names, (name) => {
        const found = labels.find((label) => sameText(label.name, name));
        return found === undefined
          ? Effect.fail(
              PlaneApi.fail(
                operation,
                "failed",
                `This Plane project has no label "${name.trim()}".`,
              ),
            )
          : Effect.succeed(found.id);
      });
    });

    const memberIds = Effect.fn("PlaneIssueTracker.memberIds")(function* (
      operation: string,
      names: ReadonlyArray<string>,
    ) {
      if (names.length === 0) return [];
      const members = yield* plane.members;
      return yield* Effect.forEach(names, (name) => {
        const found = members.find((member) => matchesUser(member, name));
        return found === undefined
          ? Effect.fail(
              PlaneApi.fail(
                operation,
                "failed",
                `"${name.trim()}" is not a member of this Plane workspace.`,
              ),
            )
          : Effect.succeed(found.id);
      });
    });

    const api: StandaloneIssueTrackerApi = {
      kind: PlaneApi.KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      parseIssueUrl: parsePlaneIssueUrl,

      probeCredential: (credential) =>
        Effect.all(
          [
            PlaneApi.toSite("probeCredential", credential),
            plane.me(credential),
            plane.projects(credential),
          ],
          { concurrency: 3 },
        ).pipe(
          Effect.map(([site, me, projects]) => ({
            account: toActor(me).login,
            // The workspace a link names, so links to another site or workspace stay foreign.
            workspace: planeWorkspace(site.origin, site.slug),
            scopes: projects.flatMap((project) =>
              project.identifier.trim() && project.name.trim()
                ? [{ key: project.identifier, name: project.name }]
                : [],
            ),
          })),
        ),

      getViewer: () => plane.me().pipe(Effect.map((me) => toActor(me).login)),

      listIssues: Effect.fn("PlaneIssueTracker.listIssues")(function* (input) {
        if (input.involvement === "mentioned") {
          return yield* PlaneApi.fail(
            "listIssues",
            "failed",
            "Plane's API cannot find the work items that mention someone.",
          );
        }
        if (input.refresh === true && input.cursor === undefined) yield* plane.forgetMetadata;
        const [site, project] = yield* Effect.all([plane.site, plane.project(input.scope)]);
        const viewer = input.involvement === "all" ? null : input.viewer;
        const keeps = (item: PlaneApi.PlaneWorkItem) => {
          const state = expanded(item.state);
          const closed = state !== null && isClosed(state);
          if (input.state === "open" && closed) return false;
          if (input.state === "closed" && !closed) return false;
          const people = (item.assignees ?? []).flatMap((user) => {
            const found = expanded(user);
            return found === null ? [] : [found];
          });
          if (
            input.assignee !== undefined &&
            !people.some((user) => matchesUser(user, input.assignee!))
          )
            return false;
          if (
            input.involvement === "assigned" &&
            !people.some((user) => matchesUser(user, viewer!))
          )
            return false;
          if (input.involvement === "authored") {
            const author = expanded(item.created_by);
            if (author === null || !matchesUser(author, viewer!)) return false;
          }
          const names = (item.labels ?? []).flatMap((label) => {
            const found = expanded(label);
            return found === null ? [] : [found.name.trim().toLowerCase()];
          });
          return (input.labels ?? []).every((label) => names.includes(label.trim().toLowerCase()));
        };
        const filtered =
          input.state !== "all" ||
          input.involvement !== "all" ||
          input.assignee !== undefined ||
          (input.labels ?? []).length > 0;
        const orderBy = input.sort === "created" ? "-created_at" : "-updated_at";
        const items: PlaneApi.PlaneWorkItem[] = [];
        let cursor = input.cursor;
        for (let page = 0; page < (filtered ? FILTERED_PAGES : 1); page += 1) {
          const read = yield* plane.listWorkItems({
            projectId: project.id,
            perPage: filtered ? PAGE : Math.min(PAGE, input.limit),
            orderBy,
            cursor,
          });
          items.push(...read.items.filter(keeps));
          cursor = read.nextCursor ?? undefined;
          if (cursor === undefined || items.length >= input.limit) break;
        }
        return {
          items: items.map((item) => toSummary(item, project.identifier, site)),
          nextCursor: cursor ?? null,
        };
      }),

      getIssue: Effect.fn("PlaneIssueTracker.getIssue")(function* (input) {
        const { key, identifier } = yield* requireKey("getIssue", input.key);
        const [site, item, me] = yield* Effect.all(
          [plane.site, plane.workItem(key), plane.me().pipe(Effect.orElseSucceed(() => null))],
          { concurrency: 3 },
        );
        const [page, states] = yield* Effect.all(
          [
            plane
              .comments({ projectId: item.project, workItemId: item.id, perPage: COMMENTS_PAGE })
              .pipe(Effect.result),
            stateIds(item.project).pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 2 },
        );
        const read = page._tag === "Success" ? page.success : null;
        const summary = toSummary(item, identifier, site, read?.total ?? read?.items.length ?? 0);
        return {
          ...summary,
          body: htmlToMarkdown(item.description_html),
          viewer: me === null ? null : toActor(me).login,
          viewerPermissions: EVERYTHING,
          states: states.map(toState),
          comments: (read?.items ?? []).map(toComment),
          commentsCursor: read?.nextCursor ?? null,
          ...(read === null ? { commentsUnavailable: true } : {}),
          events: [],
          linkedPullRequests: [],
        };
      }),

      getIssueLink: Effect.fn("PlaneIssueTracker.getIssueLink")(function* (input) {
        const { key } = yield* requireKey("getIssueLink", input.key);
        const item = yield* plane.workItem(key, ["id", "name", "sequence_id", "project"]);
        return { title: item.name.trim() || key, url: yield* issueUrl(key), displayKey: key };
      }),

      getComments: Effect.fn("PlaneIssueTracker.getComments")(function* (input) {
        const { key } = yield* requireKey("getComments", input.key);
        const item = yield* plane.workItem(key, ["id", "project", "name", "sequence_id"]);
        const page = yield* plane.comments({
          projectId: item.project,
          workItemId: item.id,
          perPage: COMMENTS_PAGE,
          cursor: input.cursor,
        });
        return { comments: page.items.map(toComment), nextCursor: page.nextCursor };
      }),

      create: Effect.fn("PlaneIssueTracker.create")(function* (input) {
        const project = yield* plane.project(input.scope);
        const [labels, assignees] = yield* Effect.all([
          labelIds("create", project.id, input.labels),
          memberIds("create", input.assignees),
        ]);
        const created = yield* plane.createWorkItem(project.id, {
          name: input.title,
          ...(input.body.trim().length === 0
            ? {}
            : { description_html: markdownToHtml(input.body) }),
          ...(labels.length === 0 ? {} : { labels }),
          ...(assignees.length === 0 ? {} : { assignees }),
        });
        const key = `${project.identifier}-${created.sequence_id}`;
        return { key, displayKey: key, url: yield* issueUrl(key) };
      }),

      comment: Effect.fn("PlaneIssueTracker.comment")(function* (input) {
        const { project, item } = yield* requireProjectItem("comment", input);
        yield* plane.addComment(project.id, item.id, markdownToHtml(input.body));
      }),

      update: Effect.fn("PlaneIssueTracker.update")(function* (input) {
        const { key, project, item } = yield* requireProjectItem("update", input);
        if (input.body !== undefined) {
          const current = yield* plane.workItem(key, [
            "id",
            "project",
            "name",
            "sequence_id",
            "description_html",
          ]);
          if (hasUnwritableContent(current.description_html)) {
            return yield* PlaneApi.fail(
              "update",
              "failed",
              "This description holds content Markdown cannot keep, such as images, mentions or merged table cells. Edit it in Plane.",
            );
          }
        }
        yield* plane.updateWorkItem(project.id, item.id, {
          ...(input.title === undefined ? {} : { name: input.title }),
          ...(input.body === undefined ? {} : { description_html: markdownToHtml(input.body) }),
          ...(input.labels === undefined
            ? {}
            : { labels: yield* labelIds("update", project.id, input.labels) }),
          ...(input.assignees === undefined
            ? {}
            : { assignees: yield* memberIds("update", input.assignees) }),
        });
      }),

      setState: Effect.fn("PlaneIssueTracker.setState")(function* (input) {
        const { project, item } = yield* requireProjectItem("setState", input);
        const states = yield* stateIds(project.id);
        const wanted = states.find((state) => state.name === input.state);
        if (wanted === undefined) {
          return yield* PlaneApi.fail(
            "setState",
            "failed",
            `Plane project ${project.identifier} has no state "${input.state}".`,
          );
        }
        yield* plane.updateWorkItem(project.id, item.id, { state: wanted.id });
      }),

      listCandidates: Effect.fn("PlaneIssueTracker.listCandidates")(function* (input) {
        const project = yield* plane.project(input.scope);
        const [labels, members] = yield* Effect.all(
          [
            // A person search does not need the label catalogue.
            input.query === undefined
              ? plane.labels(project.id)
              : Effect.succeed({ labels: [], truncated: false }),
            plane.members,
          ],
          { concurrency: 2 },
        );
        const query = input.query?.trim().toLowerCase();
        return {
          labels: labels.labels.flatMap((label) =>
            label.name.trim()
              ? [
                  {
                    name: label.name,
                    color: label.color ?? null,
                    description: label.description ?? null,
                  },
                ]
              : [],
          ),
          assignees: members
            .filter(
              (member) =>
                query === undefined ||
                [member.display_name, member.email, member.first_name, member.last_name].some(
                  (text) => text?.toLowerCase().includes(query) === true,
                ),
            )
            .map((member) => ({ ...toActor(member), id: member.id })),
          truncated: labels.truncated,
        };
      }),
    };
    return api;
  },
);
