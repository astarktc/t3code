/**
 * Plane (self-hosted or plane.so) as an issue tracker: a scope is a project identifier (`QM`), a
 * key a work item's (`QM-438`), and a state closed when its group is completed or cancelled.
 * Plane's list API filters nothing, so listings filter the pages they read; free text goes to
 * Plane's search, which answers ids alone. Plane has no mention lookup or permissions read.
 */
import * as Effect from "effect/Effect";
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueEvent,
  IssueState,
  IssueViewerPermissions,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts/issue";
import type {
  IssueTrackerError,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import {
  IssuePriority,
  IssueStateGroup,
  type IssueRelationRef,
  type IssueUnavailableField,
} from "@t3tools/contracts/fork/issueWork";
import * as Schema from "effect/Schema";

import {
  PLANE_HOST,
  PLANE_KEY_PATTERN,
  parsePlaneIssueUrl,
  planeIssueUrl,
  planeWorkspace,
} from "../shared/issueUrl.ts";
import { hasUnwritableContent, htmlToMarkdown, markdownToHtml } from "./html.ts";
import * as IntakeDecision from "./intakeDecision.ts";
import * as PlaneApi from "./PlaneApi.ts";
import { foreignParentProject, workPictureOf } from "./workPicture.ts";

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

/** No reactions or templates: Plane's public API serves neither. */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
};

/** Plane reports no per-item permissions; a refusal comes back from Plane with its reason. */
const EVERYTHING: IssueViewerPermissions = {
  setState: true,
  comment: true,
  edit: true,
  labels: true,
  assignees: true,
};

/**
 * A pending Intake entry takes one decision, which `setState` offers, and comments that name it, so
 * a client that cannot name it is offered none.
 */
const PROPOSAL: IssueViewerPermissions = {
  setState: true,
  comment: false,
  intakeComment: true,
  edit: false,
  labels: false,
  assignees: false,
};
/** Related work items a detail reads one by one for their names; later ones keep their ids. */
const RELATIONS_NAMED = 8;
/** Intake pages a key lookup reads before saying it could not finish. */
const INTAKE_PAGES = 5;

const COMMENTS_PAGE = 50;
/** The newest changes a work item shows beside its comments. */
const ACTIVITIES_PAGE = 100;
/** Renames read one by one for their new title, newest first; older ones show without it. */
const RENAMES_TITLED = 3;
/**
 * Search hits read at once. A full answer may have left some out, so the listing then applies
 * Plane's own match to the pages it reads.
 */
const SEARCH_HITS = 100;
/** Pages a filtered listing reads before handing back what it found and where to carry on. */
const FILTERED_PAGES = 3;
const PAGE = 100;
const CLOSED_GROUPS = new Set(["completed", "cancelled"]);
const GROUP_ORDER = ["backlog", "unstarted", "started", "completed", "cancelled"];

const isPriority = Schema.is(IssuePriority);
const isStateGroup = Schema.is(IssueStateGroup);

interface IntakeNames {
  readonly labels: ReadonlyMap<string, PlaneApi.PlaneLabel> | null;
  readonly people: ReadonlyMap<string, PlaneApi.PlaneUser> | null;
}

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

/** Triage states belong to Plane's intake, not the workflow a work item moves along. */
const workflow = (states: ReadonlyArray<PlaneApi.PlaneState>) =>
  states
    .filter((state) => state.is_triage !== true && state.group !== "triage")
    .toSorted((a, b) => {
      const group = GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
      return group !== 0 ? group : (a.sequence ?? 0) - (b.sequence ?? 0);
    });

const text = (value: string | null | undefined) => value?.trim() || null;

/** What a logged change's ids name: states, labels and people by id, renames by activity id. */
interface Subjects {
  readonly states: ReadonlyArray<PlaneApi.PlaneState>;
  readonly labels: ReadonlyMap<string, string>;
  readonly people: ReadonlyMap<string, string>;
  readonly titles: ReadonlyMap<string, string | null>;
}

/**
 * Plane's activity log, newest first, as events oldest first, by state groups and ids: Plane sets
 * only the new id of an added label or assignee, only the old id of a removed one. A subject not
 * named leaves its event without detail. Changes the port has no kind for (description, priority,
 * dates, relations) are left out.
 */
function toEvents(
  activities: ReadonlyArray<PlaneApi.PlaneActivity>,
  subjects: Subjects,
): IssueEvent[] {
  const closed = new Map(subjects.states.map((state) => [state.id, isClosed(state)]));
  const stateNames = new Map(subjects.states.map((state) => [state.id, state.name]));
  const named = (names: ReadonlyMap<string, string>, id: string) => text(names.get(id));
  return activities.toReversed().flatMap((activity): IssueEvent[] => {
    const event = (kind: IssueEvent["kind"], detail: string | null): IssueEvent[] => [
      {
        id: activity.id,
        kind,
        actor: actorOf(activity.actor),
        createdAt: activity.created_at,
        detail,
      },
    ];
    const added = activity.new_identifier ?? null;
    const removed = activity.old_identifier ?? null;
    switch (activity.field) {
      case "state": {
        if (added === null || added === removed) return [];
        const to = text(stateNames.get(added));
        const was = removed === null ? false : closed.get(removed);
        const is = closed.get(added);
        if (was === undefined || is === undefined) return event("state-changed", to);
        return event(is && !was ? "closed" : was && !is ? "reopened" : "state-changed", to);
      }
      case "labels":
        return added !== null
          ? event("labeled", named(subjects.labels, added))
          : removed !== null
            ? event("unlabeled", named(subjects.labels, removed))
            : [];
      case "assignees":
        return added !== null
          ? event("assigned", named(subjects.people, added))
          : removed !== null
            ? event("unassigned", named(subjects.people, removed))
            : [];
      // Plane logs a rename only when the title changed.
      case "name":
        return event("renamed", text(subjects.titles.get(activity.id)));
      default:
        return [];
    }
  });
}

/** A whole number in a search, as Plane's `\b\d+\b` finds it: no letter, digit or `_` beside it. */
const WHOLE_NUMBER = /(?<![\p{L}\p{N}_])[0-9]+(?![\p{L}\p{N}_])/gu;

/**
 * Plane's work-item search (CE `IssueSearchEndpoint`): the title or the project identifier holds
 * the text, case aside, or the work item's number is a whole number in it.
 */
function planeSearchMatches(query: string, identifier: string, item: PlaneApi.PlaneListedWorkItem) {
  const wanted = query.toUpperCase();
  return (
    item.name.toUpperCase().includes(wanted) ||
    identifier.toUpperCase().includes(wanted) ||
    Array.from(query.matchAll(WHOLE_NUMBER), (match) => Number(match[0])).includes(item.sequence_id)
  );
}

/**
 * A search listing's cursor: Plane's, then how many hits the pages before it held, so a later
 * slice knows when every hit is listed.
 */
const SEARCH_CURSOR = /^(.*)~(\d+)$/su;
/**
 * A slice that filled part-way through a page carries on from that page's next row, written
 * `<Plane's cursor>@<row>` before any search count (QM-572).
 */
const ROW_CURSOR = /^(.*)@(\d+)$/su;
function readCursor(cursor: string | undefined) {
  const match = cursor === undefined ? null : SEARCH_CURSOR.exec(cursor);
  const { plane, listed } =
    match === null ? { plane: cursor, listed: 0 } : { plane: match[1]!, listed: Number(match[2]) };
  const row = plane === undefined ? null : ROW_CURSOR.exec(plane);
  if (row === null) return { plane, listed, skip: 0 };
  const skip = Number(row[2]);
  return {
    plane: row[1]!.length === 0 ? undefined : row[1]!,
    listed,
    skip: Number.isSafeInteger(skip) ? skip : 0,
  };
}

/** An Intake listing's cursor: Plane's page cursor, then the row of that page to carry on from. */
const INTAKE_ROW = "#";
function readIntakeCursor(cursor: string | undefined) {
  const at = cursor?.lastIndexOf(INTAKE_ROW) ?? -1;
  if (cursor === undefined || at < 0) return { plane: cursor, skip: 0 };
  const skip = Number(cursor.slice(at + 1));
  const page = cursor.slice(0, at);
  return {
    plane: page.length === 0 ? undefined : page,
    skip: Number.isSafeInteger(skip) && skip >= 0 ? skip : 0,
  };
}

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
    const intake = yield* IntakeDecision.make;

    const issueUrl = (key: string) =>
      Effect.map(plane.site, (site) => planeIssueUrl(site.origin, site.slug, key));

    /**
     * Each project's identifier by id, for the items' parents: the item's own project, and the
     * project list (kept metadata) only when a parent lives in another project.
     */
    const projectIdentifiers = Effect.fn("PlaneIssueTracker.projectIdentifiers")(function* (
      own: { readonly id: string; readonly identifier: string },
      items: ReadonlyArray<PlaneApi.PlaneListedWorkItem>,
    ) {
      const known = new Map([[own.id, own.identifier]]);
      if (!items.some((item) => foreignParentProject(item) !== null)) return known;
      const projects = yield* plane.projects().pipe(Effect.orElseSucceed(() => []));
      for (const project of projects) known.set(project.id, project.identifier);
      return known;
    });

    function toSummary(
      item: PlaneApi.PlaneListedWorkItem,
      identifier: string,
      site: PlaneApi.PlaneSite,
      identifiers: ReadonlyMap<string, string>,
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
        ...workPictureOf(item, (projectId) => identifiers.get(projectId)),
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

    /** The key a write names, refused unless it is one of the bound project's. */
    const requireProjectKey = Effect.fn("PlaneIssueTracker.requireProjectKey")(function* (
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
      return { key, project: yield* plane.project(scope) };
    });

    /** The work item a write names; a pending Intake entry is none. */
    const requireProjectItem = Effect.fn("PlaneIssueTracker.requireProjectItem")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
    ) {
      const { key, project } = yield* requireProjectKey(operation, input);
      return { key, project, item: yield* plane.workItemRef(key) };
    });

    const stateIds = (projectId: string) => Effect.map(plane.states(projectId), workflow);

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

    /**
     * The names behind a work item's logged changes: labels and members from the metadata kept
     * for them, read only when a change names one, and the newest renames' titles one by one.
     * A read that fails leaves its events without their detail.
     */
    const eventSubjects = Effect.fn("PlaneIssueTracker.eventSubjects")(function* (
      projectId: string,
      workItemId: string,
      activities: ReadonlyArray<PlaneApi.PlaneActivity>,
    ) {
      const logs = (field: string) => activities.some((activity) => activity.field === field);
      const renames = activities
        .filter((activity) => activity.field === "name")
        .slice(0, RENAMES_TITLED);
      const [labels, members, titles] = yield* Effect.all(
        [
          logs("labels")
            ? plane.labels(projectId).pipe(
                Effect.map((read) => read.labels),
                Effect.orElseSucceed(() => []),
              )
            : Effect.succeed([]),
          logs("assignees")
            ? plane.members.pipe(Effect.orElseSucceed(() => []))
            : Effect.succeed([]),
          Effect.forEach(
            renames,
            (activity) =>
              plane.activityValue({ projectId, workItemId, activityId: activity.id }).pipe(
                Effect.orElseSucceed(() => null),
                Effect.map((title) => [activity.id, title] as const),
              ),
            { concurrency: RENAMES_TITLED },
          ),
        ],
        { concurrency: 3 },
      );
      return {
        labels: new Map(labels.map((label) => [label.id, label.name])),
        people: new Map(members.map((member) => [member.id, toActor(member).login])),
        titles: new Map(titles),
      };
    });

    /**
     * What blocks a work item and what it blocks (QM-564), read with its detail: the relation
     * list names ids alone, so the first few are read one by one for their key, title and state.
     * One that fails, sits in a project this account cannot see, or comes past the cap keeps
     * only its id.
     */
    const blockersOf = Effect.fn("PlaneIssueTracker.blockersOf")(function* (
      item: PlaneApi.PlaneListedWorkItem,
    ) {
      const relations = yield* plane.relations({ projectId: item.project, workItemId: item.id });
      const blockedBy = relations.blocked_by ?? [];
      const blocking = relations.blocking ?? [];
      const projectOf = new Map(
        [...blockedBy, ...blocking].map((ref) => [ref.issue_id, ref.project_id]),
      );
      const read = [...projectOf.keys()].slice(0, RELATIONS_NAMED);
      const [projects, named] = yield* Effect.all(
        [
          read.length === 0
            ? Effect.succeed([])
            : plane.projects().pipe(Effect.orElseSucceed(() => [])),
          Effect.forEach(
            read,
            (workItemId) =>
              plane.relatedWorkItem({ projectId: projectOf.get(workItemId)!, workItemId }).pipe(
                Effect.map((related) => [workItemId, related] as const),
                Effect.orElseSucceed(() => [workItemId, null] as const),
              ),
            { concurrency: 4 },
          ),
        ],
        { concurrency: 2 },
      );
      const identifiers = new Map(projects.map((project) => [project.id, project.identifier]));
      const found = new Map(named);
      const toRef = (ref: { readonly issue_id: string }): IssueRelationRef => {
        const related = found.get(ref.issue_id) ?? null;
        const identifier = related === null ? undefined : identifiers.get(related.project);
        const group = typeof related?.state === "object" ? related.state?.group : undefined;
        return {
          itemId: ref.issue_id,
          key: identifier === undefined ? null : `${identifier}-${related!.sequence_id}`,
          title: related?.name.trim() || null,
          ...(isStateGroup(group) ? { stateGroup: group } : {}),
        };
      };
      return { blockedBy: blockedBy.map(toRef), blocking: blocking.map(toRef) };
    });

    /** A pending Intake entry as a listing row: a proposal, never a workflow item. */
    function intakeSummary(
      entry: PlaneApi.PlaneIntakeEntry,
      project: PlaneApi.PlaneProject,
      site: PlaneApi.PlaneSite,
      names: IntakeNames,
    ): TrackerIssueSummary {
      const issue = entry.issue_detail;
      const key = `${project.identifier}-${issue.sequence_id}`;
      const submitted = issue.created_at ?? entry.created_at ?? "";
      const priority = issue.priority ?? undefined;
      const unavailable: IssueUnavailableField[] = [];
      /** Ids named from the kept metadata; one it does not hold makes the field unavailable. */
      const resolve = <A>(
        field: IssueUnavailableField,
        ids: ReadonlyArray<string> | null | undefined,
        known: ReadonlyMap<string, A> | null,
      ): A[] => {
        const found = (ids ?? []).flatMap((id) => {
          const value = known?.get(id);
          return value === undefined ? [] : [value];
        });
        if (ids == null || found.length < ids.length) unavailable.push(field);
        return found;
      };
      // Explicit null is nobody; an omitted author is one Plane did not say.
      const [author] =
        issue.created_by === null
          ? []
          : resolve(
              "author",
              issue.created_by === undefined ? undefined : [issue.created_by],
              names.people,
            );
      const assignees = resolve("assignees", issue.assignees, names.people);
      const labels = resolve("labels", issue.labels, names.labels);
      return {
        key,
        displayKey: key,
        title: issue.name.trim() || key,
        url: `${site.origin}/${encodeURIComponent(site.slug)}/projects/${encodeURIComponent(project.id)}/intake?currentTab=open&inboxIssueId=${encodeURIComponent(entry.issue)}`,
        author: author === undefined ? null : toActor(author),
        state: { category: "open", name: "Pending in Intake" },
        createdAt: submitted,
        updatedAt: issue.updated_at ?? submitted,
        closedAt: null,
        assignees: assignees.map(toActor),
        labels: labels.flatMap((label) =>
          label.name.trim() ? [{ name: label.name, color: label.color ?? null }] : [],
        ),
        commentCount: 0,
        itemId: issue.id,
        stateGroup: "triage",
        intakeStatus: "pending",
        ...(priority !== undefined && isPriority(priority) ? { priority } : {}),
        ...(unavailable.length === 0 ? {} : { unavailableFields: unavailable }),
      };
    }

    /**
     * The labels and people Intake entries name by id, from the metadata kept for them (read at
     * most every few minutes); a read that fails leaves those fields unavailable.
     */
    const intakeNames = Effect.fn("PlaneIssueTracker.intakeNames")(function* (
      projectId: string,
      entries: ReadonlyArray<PlaneApi.PlaneIntakeEntry>,
    ) {
      const issues = entries.map((entry) => entry.issue_detail);
      const wantsLabels = issues.some((issue) => (issue.labels?.length ?? 0) > 0);
      const wantsPeople = issues.some(
        (issue) => (issue.assignees?.length ?? 0) > 0 || issue.created_by != null,
      );
      const [labels, people] = yield* Effect.all(
        [
          wantsLabels
            ? plane.labels(projectId).pipe(
                Effect.map(
                  (read): IntakeNames["labels"] => new Map(read.labels.map((l) => [l.id, l])),
                ),
                Effect.orElseSucceed(() => null),
              )
            : Effect.succeed(new Map()),
          wantsPeople
            ? plane.members.pipe(
                Effect.map(
                  (members): IntakeNames["people"] => new Map(members.map((m) => [m.id, m])),
                ),
                Effect.orElseSucceed(() => null),
              )
            : Effect.succeed(new Map()),
        ],
        { concurrency: 2 },
      );
      return { labels, people } satisfies IntakeNames;
    });

    const isPending = (entry: PlaneApi.PlaneIntakeEntry) =>
      entry.status === IntakeDecision.INTAKE_PENDING;

    /**
     * The pending Intake entry a key names, for a key Plane's work-item lookup reports missing
     * (QM-550): a pending entry already has its number but is no work item until accepted. Only
     * a pending entry of a project this account can see counts; anything else stays missing, and
     * an Intake read that fails for another reason says so rather than reporting it missing.
     */
    const pendingIntake = Effect.fn("PlaneIssueTracker.pendingIntake")(function* (
      operation: string,
      key: string,
      identifier: string,
      missing: IssueTrackerError,
    ) {
      const sequence = Number(key.slice(identifier.length + 1));
      const stillMissing = (error: IssueTrackerError) =>
        error.reason === "not-found" ? missing : error;
      const project = yield* plane.project(identifier).pipe(Effect.mapError(stillMissing));
      let cursor: string | undefined;
      for (let page = 0; page < INTAKE_PAGES; page += 1) {
        const read = yield* plane
          .intakeEntries({ projectId: project.id, cursor })
          .pipe(Effect.mapError(stillMissing));
        const entry = read.items.find(
          (candidate) => isPending(candidate) && candidate.issue_detail.sequence_id === sequence,
        );
        if (entry !== undefined) return { project, entry };
        if (read.nextCursor === null) return yield* missing;
        cursor = read.nextCursor;
      }
      return yield* PlaneApi.fail(
        operation,
        "failed",
        `Plane project ${project.identifier}'s Intake holds more entries than were read, so ${key} could not be looked up there.`,
      );
    });

    /**
     * Where a key's comments are read: its work item, or the item its pending Intake entry proposes,
     * which Plane's lookup hides but whose comments it serves by id and keeps on acceptance.
     */
    const commentThread = Effect.fn("PlaneIssueTracker.commentThread")(function* (key: string) {
      return yield* plane.workItemRef(key).pipe(
        Effect.map((item) => ({ projectId: item.project, workItemId: item.id })),
        Effect.catchIf(
          (error) => error.reason === "not-found",
          (missing) =>
            pendingIntake("getComments", key, key.slice(0, key.lastIndexOf("-")), missing).pipe(
              Effect.map(({ project, entry }) => ({
                projectId: project.id,
                workItemId: entry.issue,
              })),
            ),
        ),
      );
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
        const query = input.query?.trim() ?? "";
        const hits =
          query.length === 0
            ? null
            : new Set(
                yield* plane.searchWorkItems({
                  projectId: project.id,
                  query,
                  limit: SEARCH_HITS,
                }),
              );
        if (hits !== null && hits.size === 0) return { items: [], nextCursor: null };
        // Plane's search answers in no order, so the listing's pages give the requested one.
        const complete = hits !== null && hits.size < SEARCH_HITS;
        const found = (item: PlaneApi.PlaneListedWorkItem) =>
          hits === null ||
          hits.has(item.id) ||
          (!complete && planeSearchMatches(query, project.identifier, item));
        const viewer = input.involvement === "all" ? null : input.viewer;
        const keeps = (item: PlaneApi.PlaneListedWorkItem) => {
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
          hits !== null ||
          input.state !== "all" ||
          input.involvement !== "all" ||
          input.assignee !== undefined ||
          (input.labels ?? []).length > 0;
        const orderBy = input.sort === "created" ? "-created_at" : "-updated_at";
        const items: PlaneApi.PlaneListedWorkItem[] = [];
        const from = readCursor(input.cursor);
        let cursor = from.plane;
        let skip = from.skip;
        // Hits on the rows read so far, this slice's and the earlier ones', kept or not.
        let listed = from.listed;
        const counted = (rows: ReadonlyArray<PlaneApi.PlaneListedWorkItem>) =>
          complete ? rows.filter((item) => hits.has(item.id)).length : 0;
        const wanted = (item: PlaneApi.PlaneListedWorkItem) => found(item) && keeps(item);
        let resume: string | null = null;
        for (let page = 0; page < (filtered ? FILTERED_PAGES : 1); page += 1) {
          const read = yield* plane.listWorkItems({
            projectId: project.id,
            perPage: filtered ? PAGE : Math.min(PAGE, input.limit),
            orderBy,
            cursor,
          });
          const rows = read.items;
          let row = skip;
          for (; row < rows.length && items.length < input.limit; row += 1) {
            if (wanted(rows[row]!)) items.push(rows[row]!);
          }
          // Full with matches left on this page: the next slice starts at the next row.
          if (rows.slice(row).some(wanted)) {
            listed += counted(rows.slice(skip, row));
            resume = `${cursor ?? ""}@${row}${complete ? `~${listed}` : ""}`;
            break;
          }
          listed += counted(rows.slice(skip));
          skip = 0;
          // Once every hit has been listed, later pages hold no more.
          cursor = complete && listed >= hits.size ? undefined : (read.nextCursor ?? undefined);
          if (cursor === undefined || items.length >= input.limit) break;
        }
        const identifiers = yield* projectIdentifiers(project, items);
        return {
          items: items.map((item) => toSummary(item, project.identifier, site, identifiers)),
          nextCursor:
            resume ?? (cursor === undefined ? null : complete ? `${cursor}~${listed}` : cursor),
        };
      }),

      /**
       * Pending Intake entries, newest first as Plane lists them, filtered from the pages read
       * (Plane's list answers every status). Entries carry no resolved labels or people, so a
       * listing narrowed by them is refused rather than answered empty.
       */
      listIntake: Effect.fn("PlaneIssueTracker.listIntake")(function* (input) {
        if (
          input.involvement !== "all" ||
          input.assignee !== undefined ||
          (input.labels ?? []).length > 0
        ) {
          return yield* PlaneApi.fail(
            "listIntake",
            "failed",
            "Plane's Intake entries cannot be narrowed by people or labels.",
          );
        }
        if (input.state === "closed") return { items: [], nextCursor: null };
        const [site, project] = yield* Effect.all([plane.site, plane.project(input.scope)]);
        const query = input.query?.trim().toUpperCase() ?? "";
        const keeps = (entry: PlaneApi.PlaneIntakeEntry) =>
          isPending(entry) &&
          (query.length === 0 || entry.issue_detail.name.toUpperCase().includes(query));
        const items: PlaneApi.PlaneIntakeEntry[] = [];
        let { plane: cursor, skip } = readIntakeCursor(input.cursor);
        let next: string | null = null;
        for (let page = 0; page < FILTERED_PAGES; page += 1) {
          const read = yield* plane.intakeEntries({ projectId: project.id, cursor });
          const rows = read.items;
          let row = skip;
          for (; row < rows.length && items.length < input.limit; row += 1) {
            if (keeps(rows[row]!)) items.push(rows[row]!);
          }
          // A full slice part-way through a page carries on from the next row of that page.
          if (row < rows.length && rows.slice(row).some(keeps)) {
            next = `${cursor ?? ""}${INTAKE_ROW}${row}`;
            break;
          }
          next = read.nextCursor;
          if (next === null || items.length >= input.limit) break;
          cursor = next;
          skip = 0;
        }
        const names = yield* intakeNames(project.id, items);
        return {
          items: items.map((entry) => intakeSummary(entry, project, site, names)),
          nextCursor: next,
        };
      }),

      getIssue: Effect.fn("PlaneIssueTracker.getIssue")(function* (input) {
        const { key, identifier } = yield* requireKey("getIssue", input.key);
        const [site, found, me] = yield* Effect.all(
          [
            plane.site,
            plane.workItem(key).pipe(
              Effect.map((item) => ({ item, pending: null })),
              Effect.catchIf(
                (error) => error.reason === "not-found",
                (missing) =>
                  pendingIntake("getIssue", key, identifier, missing).pipe(
                    Effect.map((pending) => ({ item: null, pending })),
                  ),
              ),
            ),
            plane.me().pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 3 },
        );
        if (found.pending !== null) {
          const { project, entry } = found.pending;
          const [names, page, states] = yield* Effect.all(
            [
              intakeNames(project.id, [entry]),
              plane
                .comments({
                  projectId: project.id,
                  workItemId: entry.issue,
                  perPage: COMMENTS_PAGE,
                })
                .pipe(Effect.orElseSucceed(() => null)),
              plane.states(project.id).pipe(Effect.orElseSucceed(() => [])),
            ],
            { concurrency: 3 },
          );
          return {
            ...intakeSummary(entry, project, site, names),
            commentCount: page?.total ?? page?.items.length ?? 0,
            body: htmlToMarkdown(entry.issue_detail.description_html),
            viewer: me === null ? null : toActor(me).login,
            viewerPermissions: PROPOSAL,
            // Where accepting may put it.
            states: workflow(states).map(toState),
            comments: (page?.items ?? []).map(toComment),
            commentsCursor: page?.nextCursor ?? null,
            ...(page === null ? { commentsUnavailable: true } : {}),
            events: [],
            linkedPullRequests: [],
          };
        }
        const item = found.item;
        const [page, states, activities, blockers] = yield* Effect.all(
          [
            plane
              .comments({ projectId: item.project, workItemId: item.id, perPage: COMMENTS_PAGE })
              .pipe(Effect.result),
            plane.states(item.project).pipe(Effect.orElseSucceed(() => [])),
            plane
              .activities({
                projectId: item.project,
                workItemId: item.id,
                perPage: ACTIVITIES_PAGE,
              })
              .pipe(
                Effect.map((read) => read.items),
                Effect.orElseSucceed(() => []),
              ),
            input.blockers === true
              ? blockersOf(item).pipe(Effect.orElseSucceed(() => null))
              : Effect.succeed(null),
          ],
          { concurrency: 4 },
        );
        const read = page._tag === "Success" ? page.success : null;
        const subjects = yield* eventSubjects(item.project, item.id, activities);
        const identifiers = yield* projectIdentifiers({ id: item.project, identifier }, [item]);
        const summary = toSummary(
          item,
          identifier,
          site,
          identifiers,
          read?.total ?? read?.items.length ?? 0,
        );
        return {
          ...summary,
          ...(blockers === null ? {} : { blockers }),
          body: htmlToMarkdown(item.description_html),
          viewer: me === null ? null : toActor(me).login,
          viewerPermissions: EVERYTHING,
          states: workflow(states).map(toState),
          comments: (read?.items ?? []).map(toComment),
          commentsCursor: read?.nextCursor ?? null,
          ...(read === null ? { commentsUnavailable: true } : {}),
          events: toEvents(activities, { ...subjects, states }),
          linkedPullRequests: [],
        };
      }),

      getIssueLink: Effect.fn("PlaneIssueTracker.getIssueLink")(function* (input) {
        const { key } = yield* requireKey("getIssueLink", input.key);
        const item = yield* plane.workItemRef(key);
        return { title: item.name.trim() || key, url: yield* issueUrl(key), displayKey: key };
      }),

      getComments: Effect.fn("PlaneIssueTracker.getComments")(function* (input) {
        const { key } = yield* requireKey("getComments", input.key);
        const page = yield* plane.comments({
          ...(yield* commentThread(key)),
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
        const html = markdownToHtml(input.body);
        if (input.intakeItemId === undefined) {
          const { project, item } = yield* requireProjectItem("comment", input);
          return yield* plane.addComment(project.id, item.id, html);
        }
        const { key, project } = yield* requireProjectKey("comment", input);
        const proposal = yield* intake.requirePending("comment", {
          key,
          project,
          itemId: input.intakeItemId,
        });
        yield* plane.addComment(proposal.projectId, proposal.workItemId, html);
      }),

      decideIntake: Effect.fn("PlaneIssueTracker.decideIntake")(function* (input) {
        const { key, project } = yield* requireProjectKey("decideIntake", input);
        yield* intake.decide({
          key,
          project,
          itemId: input.itemId,
          resolution: input.resolution,
          destinations: stateIds(project.id),
          targetItem: (target) =>
            requireProjectItem("decideIntake", { scope: input.scope, key: target }).pipe(
              Effect.map((original) => ({ id: original.item.id, key: original.key })),
            ),
        });
      }),

      update: Effect.fn("PlaneIssueTracker.update")(function* (input) {
        const { key, project, item } = yield* requireProjectItem("update", input);
        if (input.body !== undefined) {
          const current = yield* plane.workItemDescription(key);
          if (hasUnwritableContent(current.description_html)) {
            return yield* PlaneApi.fail(
              "update",
              "failed",
              "This description holds content Markdown cannot keep, such as images, mentions, underlined or coloured text, or merged table cells. Edit it in Plane.",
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
