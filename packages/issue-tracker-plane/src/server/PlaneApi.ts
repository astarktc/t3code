/**
 * Plane's REST API (v1), signed with the API key saved in Settings and sent to the saved site and
 * workspace. Plane allows a key 60 requests a minute, shared with every tool using it, so
 * metadata reads are kept for a while and listings never read item by item.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { PLANE_KIND, planeSiteOrigin, planeWorkspaceSlug } from "../shared/issueUrl.ts";

export const KIND = PLANE_KIND;
const REQUEST_TIMEOUT = "30 seconds";
/** Cloudflare turns some default client signatures away with `error code: 1010`. */
const USER_AGENT = "T3Code-IssueTracker-Plane/1";
const PAGE = 100;
/** Pages read of a list that only feeds a picker; past it the list is reported truncated. */
const MAX_PAGES = 5;
/** Projects, states, labels and members change rarely; re-read after this, or on a refresh. */
const METADATA_TTL_MS = 5 * 60_000;

const User = Schema.Struct({
  id: Schema.String,
  display_name: Schema.optional(Schema.NullOr(Schema.String)),
  first_name: Schema.optional(Schema.NullOr(Schema.String)),
  last_name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
  avatar: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneUser = typeof User.Type;

const State = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  group: Schema.String,
  sequence: Schema.optional(Schema.NullOr(Schema.Number)),
  is_triage: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
export type PlaneState = typeof State.Type;

const Label = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneLabel = typeof Label.Type;

const Project = Schema.Struct({
  id: Schema.String,
  identifier: Schema.String,
  name: Schema.String,
});
export type PlaneProject = typeof Project.Type;

/**
 * A reply Plane is asked to cut down to some fields, with the schema that reads it. The field list is
 * the schema's own keys, so a read never asks for less than its schema requires.
 */
const projection = <F extends Schema.Struct.Fields>(fields: F) => ({
  schema: Schema.Struct(fields),
  fields: Object.keys(fields).join(","),
});

/** What a write needs to address a work item and name it. */
const WORK_ITEM_REF = {
  id: Schema.String,
  name: Schema.String,
  sequence_id: Schema.Number,
  project: Schema.String,
};
const WorkItemRef = projection(WORK_ITEM_REF);
export type PlaneWorkItemRef = typeof WorkItemRef.schema.Type;

const WorkItemDescription = projection({
  ...WORK_ITEM_REF,
  description_html: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneWorkItemDescription = typeof WorkItemDescription.schema.Type;

/**
 * Expanded, the parent's id, number and project (`IssueLiteSerializer`); a Plane without that
 * expansion answers the id alone, and an older one an object of nulls for no parent.
 */
const ParentRef = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  sequence_id: Schema.optional(Schema.NullOr(Schema.Number)),
  project_id: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneParentRef = typeof ParentRef.Type;

/** What a work picture reads beside the listing (QM-564); dates are calendar days. */
const WORK_PICTURE = {
  parent: Schema.optional(Schema.NullOr(Schema.Union([ParentRef, Schema.String]))),
  priority: Schema.optional(Schema.NullOr(Schema.String)),
  start_date: Schema.optional(Schema.NullOr(Schema.String)),
  target_date: Schema.optional(Schema.NullOr(Schema.String)),
};

/**
 * Everything a listing shows; the description stays behind, as the largest field by far. Expanded
 * relations arrive as objects; a field read without expansion is an id.
 */
const LISTED_WORK_ITEM = {
  ...WORK_ITEM_REF,
  state: Schema.optional(Schema.NullOr(Schema.Union([State, Schema.String]))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.Union([Label, Schema.String])))),
  assignees: Schema.optional(Schema.NullOr(Schema.Array(Schema.Union([User, Schema.String])))),
  created_by: Schema.optional(Schema.NullOr(Schema.Union([User, Schema.String]))),
  created_at: Schema.String,
  updated_at: Schema.String,
  completed_at: Schema.optional(Schema.NullOr(Schema.String)),
  ...WORK_PICTURE,
};
const ListedWorkItem = projection(LISTED_WORK_ITEM);
export type PlaneListedWorkItem = typeof ListedWorkItem.schema.Type;

/** A whole work item, read without a projection. */
const WorkItem = Schema.Struct({
  ...LISTED_WORK_ITEM,
  description_html: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneWorkItem = typeof WorkItem.Type;

const Comment = Schema.Struct({
  id: Schema.String,
  comment_html: Schema.optional(Schema.NullOr(Schema.String)),
  actor: Schema.optional(Schema.NullOr(Schema.Union([User, Schema.String]))),
  created_at: Schema.String,
  access: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneComment = typeof Comment.Type;

/**
 * One change Plane logged on a work item: the field and the ids of what it changed from and to.
 * The values themselves stay behind: a description edit carries both whole bodies.
 */
const Activity = projection({
  id: Schema.String,
  field: Schema.optional(Schema.NullOr(Schema.String)),
  old_identifier: Schema.optional(Schema.NullOr(Schema.String)),
  new_identifier: Schema.optional(Schema.NullOr(Schema.String)),
  actor: Schema.optional(Schema.NullOr(Schema.Union([User, Schema.String]))),
  created_at: Schema.String,
});
export type PlaneActivity = typeof Activity.schema.Type;

const ActivityValue = projection({
  id: Schema.String,
  new_value: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * One Intake entry and the work item it proposes (`IntakeIssueSerializer`). Status codes on CE:
 * -2 pending, -1 declined, 0 snoozed, 1 accepted, 2 duplicate.
 */
const IntakeEntry = Schema.Struct({
  id: Schema.String,
  status: Schema.Number,
  issue: Schema.String,
  /** The work item a duplicate repeats. */
  duplicate_to: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  issue_detail: Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    sequence_id: Schema.Number,
    description_html: Schema.optional(Schema.NullOr(Schema.String)),
    priority: Schema.optional(Schema.NullOr(Schema.String)),
    created_at: Schema.optional(Schema.NullOr(Schema.String)),
    updated_at: Schema.optional(Schema.NullOr(Schema.String)),
    // Ids: the Intake list expands neither labels nor people.
    labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    assignees: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    created_by: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
export type PlaneIntakeEntry = typeof IntakeEntry.Type;

/** Where a work item stands: its state by id and its due date. */
const WorkItemPlacement = projection({
  id: Schema.String,
  state: Schema.optional(Schema.NullOr(Schema.String)),
  target_date: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PlaneWorkItemPlacement = typeof WorkItemPlacement.schema.Type;

const RelationRef = Schema.Struct({ project_id: Schema.String, issue_id: Schema.String });
/** A work item's relations, both directions, by kind; other kinds are not read. */
const Relations = Schema.Struct({
  blocking: Schema.optional(Schema.Array(RelationRef)),
  blocked_by: Schema.optional(Schema.Array(RelationRef)),
});
export type PlaneRelations = typeof Relations.Type;

/** What names a related work item: its number, title and state. */
const RelatedWorkItem = projection({
  ...WORK_ITEM_REF,
  state: Schema.optional(Schema.NullOr(Schema.Union([State, Schema.String]))),
});
export type PlaneRelatedWorkItem = typeof RelatedWorkItem.schema.Type;

/** Plane's work-item search answers names and ids alone, never a page. */
const SearchHits = Schema.Struct({
  issues: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const Page = <S extends Schema.Top>(item: S) =>
  Schema.Struct({
    results: Schema.Array(item),
    next_cursor: Schema.optional(Schema.NullOr(Schema.String)),
    next_page_results: Schema.optional(Schema.NullOr(Schema.Boolean)),
    total_count: Schema.optional(Schema.NullOr(Schema.Number)),
  });

export interface PlanePage<A> {
  readonly items: ReadonlyArray<A>;
  readonly nextCursor: string | null;
  readonly total: number | null;
}

const ErrorBody = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

/** Where every read and write goes, out of a saved or a candidate credential. */
export interface PlaneSite {
  readonly origin: string;
  readonly slug: string;
  readonly apiKey: string;
  readonly access: { readonly id: string; readonly secret: string } | null;
}

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

/**
 * The secret is the API key alone, or the key, the Access client id and the Access client secret
 * separated by spaces: the Access pair is a secret too, and a credential's fields are not kept as
 * one, so it cannot be a field of its own.
 */
export function parseSecret(token: string): Pick<PlaneSite, "apiKey" | "access"> | null {
  const parts = token.trim().split(/\s+/u);
  const [apiKey, id, secret] = parts;
  if (apiKey === undefined || apiKey.length === 0) return null;
  if (parts.length === 1) return { apiKey, access: null };
  return parts.length === 3 && id !== undefined && secret !== undefined
    ? { apiKey, access: { id, secret } }
    : null;
}

export const toSite = Effect.fn("PlaneApi.toSite")(function* (
  operation: string,
  credential: IssueTrackerCredential,
): Effect.fn.Return<PlaneSite, IssueTrackerError> {
  const origin = planeSiteOrigin(credential.fields["site"] ?? "");
  const slug = planeWorkspaceSlug(credential.fields["workspace"] ?? "");
  const secret = parseSecret(credential.token);
  if (origin === null) {
    return yield* fail(operation, "unauthenticated", "Enter the Plane site as plane.example.com.");
  }
  if (slug === null) {
    return yield* fail(
      operation,
      "unauthenticated",
      "Enter the workspace slug as Plane's own URLs name it: plane.example.com/<slug>/.",
    );
  }
  if (secret === null) {
    return yield* fail(
      operation,
      "unauthenticated",
      "Enter the API key, or the API key, the Cloudflare Access client id and the Access client secret separated by spaces.",
    );
  }
  return { origin, slug, ...secret };
});

/** `Retry-After` seconds, else Plane's own `X-RateLimit-Reset` epoch seconds. */
function retryAt(headers: Readonly<Record<string, string | undefined>>, now: number) {
  const after = headers["retry-after"]?.trim() ?? "";
  if (/^\d+$/u.test(after)) return now + Number(after) * 1_000;
  const reset = headers["x-ratelimit-reset"]?.trim() ?? "";
  return /^\d+$/u.test(reset) ? Math.max(now, Number(reset) * 1_000) : undefined;
}

/** The first message Plane wrote: `{"error": …}`, `{"detail": …}` or a field's list. */
function said(body: string): string | undefined {
  return Option.match(decodeErrorBody(body), {
    onNone: () => undefined,
    onSome: (error) =>
      Object.values(error)
        .flatMap((value) => (Array.isArray(value) ? value : [value]))
        .find((value): value is string => typeof value === "string" && value.trim().length > 0)
        ?.trim(),
  });
}

type Query = Readonly<Record<string, string | number | undefined>>;

export interface PlaneWorkItemFields {
  readonly name?: string;
  readonly description_html?: string;
  readonly state?: string;
  readonly labels?: ReadonlyArray<string>;
  readonly assignees?: ReadonlyArray<string>;
  readonly target_date?: string;
}

export class PlaneApi extends Context.Service<
  PlaneApi,
  {
    /** The saved site. Fails when Plane is not connected. */
    readonly site: Effect.Effect<PlaneSite, IssueTrackerError>;
    /** Takes the credential so it can vet a new one before it is stored. */
    readonly me: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<PlaneUser, IssueTrackerError>;
    readonly projects: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ReadonlyArray<PlaneProject>, IssueTrackerError>;
    /** The project a scope names, re-reading the list once before reporting it missing. */
    readonly project: (identifier: string) => Effect.Effect<PlaneProject, IssueTrackerError>;
    /** Forgets the metadata kept for the saved site, so the next read asks Plane again. */
    readonly forgetMetadata: Effect.Effect<void, IssueTrackerError>;
    readonly listWorkItems: (input: {
      readonly projectId: string;
      readonly perPage: number;
      readonly orderBy: "-created_at" | "-updated_at";
      readonly cursor?: string | undefined;
    }) => Effect.Effect<PlanePage<PlaneListedWorkItem>, IssueTrackerError>;
    /** By `QM-438`, with state, labels, assignees and author expanded. */
    readonly workItem: (key: string) => Effect.Effect<PlaneWorkItem, IssueTrackerError>;
    /** By `QM-438`, only what addresses and names it. */
    readonly workItemRef: (key: string) => Effect.Effect<PlaneWorkItemRef, IssueTrackerError>;
    /** By `QM-438`, what addresses it and its description. */
    readonly workItemDescription: (
      key: string,
    ) => Effect.Effect<PlaneWorkItemDescription, IssueTrackerError>;
    /** Newest first. */
    readonly comments: (input: {
      readonly projectId: string;
      readonly workItemId: string;
      readonly perPage: number;
      readonly cursor?: string | undefined;
    }) => Effect.Effect<PlanePage<PlaneComment>, IssueTrackerError>;
    /**
     * Newest first: what Plane logged on a work item besides its comments, reactions and votes.
     */
    readonly activities: (input: {
      readonly projectId: string;
      readonly workItemId: string;
      readonly perPage: number;
    }) => Effect.Effect<PlanePage<PlaneActivity>, IssueTrackerError>;
    /** What one logged change set its field to, such as a new title. */
    readonly activityValue: (input: {
      readonly projectId: string;
      readonly workItemId: string;
      readonly activityId: string;
    }) => Effect.Effect<string | null, IssueTrackerError>;
    /**
     * The ids of a project's work items whose title or project identifier holds the text, or
     * whose number stands whole in it, at most `limit` of them, in no particular order.
     */
    readonly searchWorkItems: (input: {
      readonly projectId: string;
      readonly query: string;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<string>, IssueTrackerError>;
    readonly states: (
      projectId: string,
    ) => Effect.Effect<ReadonlyArray<PlaneState>, IssueTrackerError>;
    readonly relations: (input: {
      readonly projectId: string;
      readonly workItemId: string;
    }) => Effect.Effect<PlaneRelations, IssueTrackerError>;
    /** By project and id, only what names it. */
    readonly relatedWorkItem: (input: {
      readonly projectId: string;
      readonly workItemId: string;
    }) => Effect.Effect<PlaneRelatedWorkItem, IssueTrackerError>;
    /** Every status: Plane's list ignores a status filter. Never kept, since triage moves it. */
    readonly intakeEntries: (input: {
      readonly projectId: string;
      readonly cursor?: string | undefined;
    }) => Effect.Effect<PlanePage<PlaneIntakeEntry>, IssueTrackerError>;
    /** One entry by the id of the work item it proposes, whatever its status. */
    readonly intakeEntry: (input: {
      readonly projectId: string;
      readonly workItemId: string;
    }) => Effect.Effect<PlaneIntakeEntry, IssueTrackerError>;
    /** Success only means Plane answered: it ignores a decision this account may not make. */
    readonly decideIntakeEntry: (input: {
      readonly projectId: string;
      readonly workItemId: string;
      readonly status: number;
      readonly duplicateTo?: string;
    }) => Effect.Effect<void, IssueTrackerError>;
    /** By project and id; an item still in triage is not found. */
    readonly workItemPlacement: (input: {
      readonly projectId: string;
      readonly workItemId: string;
    }) => Effect.Effect<PlaneWorkItemPlacement, IssueTrackerError>;
    readonly labels: (
      projectId: string,
    ) => Effect.Effect<
      { readonly labels: ReadonlyArray<PlaneLabel>; readonly truncated: boolean },
      IssueTrackerError
    >;
    readonly members: Effect.Effect<ReadonlyArray<PlaneUser>, IssueTrackerError>;
    readonly createWorkItem: (
      projectId: string,
      fields: PlaneWorkItemFields & { readonly name: string },
    ) => Effect.Effect<PlaneWorkItem, IssueTrackerError>;
    readonly updateWorkItem: (
      projectId: string,
      workItemId: string,
      fields: PlaneWorkItemFields,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly addComment: (
      projectId: string,
      workItemId: string,
      html: string,
    ) => Effect.Effect<void, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-plane/server/PlaneApi") {}

const ITEM_EXPAND = "state,labels,assignees,created_by,parent";

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  const kept = new Map<string, { readonly until: number; readonly value: unknown }>();

  const storedSite = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "Plane is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => toSite(operation, credential)),
    );

  /** One read per site and key until it ages out; failures are never kept. */
  const keep = Effect.fn("PlaneApi.keep")(function* <A>(
    site: PlaneSite,
    key: string,
    read: Effect.Effect<A, IssueTrackerError>,
  ): Effect.fn.Return<A, IssueTrackerError> {
    const id = `${site.origin}/${site.slug} ${key}`;
    const now = yield* Clock.currentTimeMillis;
    const hit = kept.get(id);
    if (hit !== undefined && hit.until > now) return hit.value as A;
    const value = yield* read;
    kept.set(id, { until: now + METADATA_TTL_MS, value });
    return value;
  });

  const refusal = Effect.fn("PlaneApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    if (response.status === 429) {
      return yield* fail(
        operation,
        "rate-limited",
        "Plane's rate limit for this API key was reached.",
        {
          retryAt: retryAt(response.headers, now),
        },
      );
    }
    if (response.status === 401) {
      return yield* fail(operation, "unauthenticated", "Plane rejected the API key.");
    }
    if (/error code: 1010/u.test(body)) {
      return yield* fail(
        operation,
        "failed",
        "Cloudflare turned the request away by its client signature (error code 1010).",
      );
    }
    if (response.status === 404) {
      return yield* fail(
        operation,
        "not-found",
        said(body) ?? "Plane has nothing at that address.",
      );
    }
    if (response.status === 403) {
      return yield* fail(
        operation,
        "forbidden",
        said(body) ?? "This Plane account is not allowed to do that.",
      );
    }
    return yield* fail(
      operation,
      "failed",
      said(body) ?? `Plane returned HTTP ${response.status}.`,
    );
  });

  const send = Effect.fn("PlaneApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    request: {
      readonly method: "GET" | "POST" | "PATCH";
      /** Under the workspace, or from the site's root when it starts with `/`. */
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly credential?: IssueTrackerCredential | undefined;
      /** Opens the detail of a failure that can hide a write that landed; a refusal never has it. */
      readonly unconfirmed?: string;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "plane.operation": operation });
    const site =
      request.credential === undefined
        ? yield* storedSite(operation)
        : yield* toSite(operation, request.credential);
    const path = request.path.startsWith("/")
      ? request.path
      : `/api/v1/workspaces/${encodeURIComponent(site.slug)}/${request.path}`;
    const base = HttpClientRequest.make(request.method)(`${site.origin}${path}`, {
      urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as const],
      ),
    }).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeaders({
        "user-agent": USER_AGENT,
        "x-api-key": site.apiKey,
        ...(site.access === null
          ? {}
          : {
              "cf-access-client-id": site.access.id,
              "cf-access-client-secret": site.access.secret,
            }),
      }),
    );
    const unsure = (detail: string) =>
      request.unconfirmed === undefined ? detail : `${request.unconfirmed} ${detail}`;
    const unreachable = (cause: unknown) =>
      fail(operation, "failed", unsure("Plane could not be reached."), { cause });
    return yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          request.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
        )
        .pipe(Effect.mapError(unreachable));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response).pipe(
          Effect.mapError((error) =>
            response.status < 500
              ? error
              : fail(operation, error.reason, unsure(error.detail), { cause: error }),
          ),
        );
      }
      // Cloudflare Access answers a request without its token with its login page.
      if (/text\/html/iu.test(response.headers["content-type"] ?? "")) {
        return yield* fail(
          operation,
          "unauthenticated",
          "Cloudflare Access turned the request away. Enter the Access client id and secret after the API key, separated by spaces.",
        );
      }
      if (response.status === 204) return undefined as S["Type"];
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", unsure("Plane returned an unexpected body."), { cause }),
        ),
      );
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) => (Cause.isTimeoutError(error) ? unreachable(error) : error)),
    );
  });

  const toPage = <A>(page: {
    readonly results: ReadonlyArray<A>;
    readonly next_cursor?: string | null | undefined;
    readonly next_page_results?: boolean | null | undefined;
    readonly total_count?: number | null | undefined;
  }): PlanePage<A> => ({
    items: page.results,
    nextCursor: page.next_page_results === true ? (page.next_cursor ?? null) : null,
    total: page.total_count ?? null,
  });

  /** Reads cursor pages until Plane has no more or the cap is reached. */
  const paged = Effect.fn("PlaneApi.paged")(function* <A>(
    read: (cursor: string | undefined) => Effect.Effect<PlanePage<A>, IssueTrackerError>,
  ): Effect.fn.Return<
    { readonly items: ReadonlyArray<A>; readonly truncated: boolean },
    IssueTrackerError
  > {
    const items: A[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const batch = yield* read(cursor);
      items.push(...batch.items);
      if (batch.nextCursor === null) return { items, truncated: false };
      cursor = batch.nextCursor;
    }
    return { items, truncated: true };
  });

  const me: PlaneApi["Service"]["me"] = (credential) =>
    send("me", User, { method: "GET", path: "/api/v1/users/me/", credential });

  const readProjects = (credential?: IssueTrackerCredential) =>
    paged((cursor) =>
      send("projects", Page(Project), {
        method: "GET",
        path: "projects/",
        query: { per_page: PAGE, cursor },
        credential,
      }).pipe(Effect.map(toPage)),
    ).pipe(Effect.map((page) => page.items));

  const projects: PlaneApi["Service"]["projects"] = (credential) =>
    credential === undefined
      ? Effect.flatMap(storedSite("projects"), (site) => keep(site, "projects", readProjects()))
      : readProjects(credential);

  const project: PlaneApi["Service"]["project"] = Effect.fn("PlaneApi.project")(
    function* (identifier) {
      const wanted = identifier.trim().toUpperCase();
      const find = (list: ReadonlyArray<PlaneProject>) =>
        list.find((candidate) => candidate.identifier.toUpperCase() === wanted);
      const site = yield* storedSite("project");
      const known = find(yield* keep(site, "projects", readProjects()));
      if (known !== undefined) return known;
      // A project made since the list was read.
      const fresh = yield* readProjects();
      kept.set(`${site.origin}/${site.slug} projects`, {
        until: (yield* Clock.currentTimeMillis) + METADATA_TTL_MS,
        value: fresh,
      });
      const found = find(fresh);
      if (found !== undefined) return found;
      return yield* fail(
        "project",
        "not-found",
        `Plane has no project ${wanted} that this account can see.`,
      );
    },
  );

  const forgetMetadata = Effect.map(storedSite("forgetMetadata"), (site) => {
    const prefix = `${site.origin}/${site.slug} `;
    for (const key of kept.keys()) if (key.startsWith(prefix)) kept.delete(key);
  });

  const listWorkItems: PlaneApi["Service"]["listWorkItems"] = (input) =>
    send("listWorkItems", Page(ListedWorkItem.schema), {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/`,
      query: {
        per_page: input.perPage,
        order_by: input.orderBy,
        expand: ITEM_EXPAND,
        fields: ListedWorkItem.fields,
        cursor: input.cursor,
      },
    }).pipe(Effect.map(toPage));

  const workItem: PlaneApi["Service"]["workItem"] = (key) =>
    send("workItem", WorkItem, {
      method: "GET",
      path: `work-items/${encodeURIComponent(key)}/`,
      query: { expand: ITEM_EXPAND },
    });

  const workItemRef: PlaneApi["Service"]["workItemRef"] = (key) =>
    send("workItem", WorkItemRef.schema, {
      method: "GET",
      path: `work-items/${encodeURIComponent(key)}/`,
      query: { fields: WorkItemRef.fields },
    });

  const workItemDescription: PlaneApi["Service"]["workItemDescription"] = (key) =>
    send("workItem", WorkItemDescription.schema, {
      method: "GET",
      path: `work-items/${encodeURIComponent(key)}/`,
      query: { fields: WorkItemDescription.fields },
    });

  const comments: PlaneApi["Service"]["comments"] = (input) =>
    send("comments", Page(Comment), {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/${encodeURIComponent(input.workItemId)}/comments/`,
      query: {
        per_page: input.perPage,
        order_by: "-created_at",
        expand: "actor",
        cursor: input.cursor,
      },
    }).pipe(Effect.map(toPage));

  const activities: PlaneApi["Service"]["activities"] = (input) =>
    send("activities", Page(Activity.schema), {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/${encodeURIComponent(input.workItemId)}/activities/`,
      query: {
        per_page: input.perPage,
        order_by: "-created_at",
        expand: "actor",
        fields: Activity.fields,
      },
    }).pipe(Effect.map(toPage));

  const activityValue: PlaneApi["Service"]["activityValue"] = (input) =>
    send("activityValue", ActivityValue.schema, {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/${encodeURIComponent(input.workItemId)}/activities/${encodeURIComponent(input.activityId)}/`,
      query: { fields: ActivityValue.fields },
    }).pipe(Effect.map((activity) => activity.new_value ?? null));

  const searchWorkItems: PlaneApi["Service"]["searchWorkItems"] = (input) =>
    send("searchWorkItems", SearchHits, {
      method: "GET",
      path: "work-items/search/",
      query: { search: input.query, project_id: input.projectId, limit: input.limit },
    }).pipe(Effect.map((answer) => answer.issues.map((hit) => hit.id)));

  const states: PlaneApi["Service"]["states"] = (projectId) =>
    Effect.flatMap(storedSite("states"), (site) =>
      keep(
        site,
        `states ${projectId}`,
        paged((cursor) =>
          send("states", Page(State), {
            method: "GET",
            path: `projects/${encodeURIComponent(projectId)}/states/`,
            query: { per_page: PAGE, cursor },
          }).pipe(Effect.map(toPage)),
        ).pipe(Effect.map((page) => page.items)),
      ),
    );

  const relations: PlaneApi["Service"]["relations"] = (input) =>
    send("relations", Relations, {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/${encodeURIComponent(input.workItemId)}/relations/`,
    });

  const relatedWorkItem: PlaneApi["Service"]["relatedWorkItem"] = (input) =>
    send("relatedWorkItem", RelatedWorkItem.schema, {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/${encodeURIComponent(input.workItemId)}/`,
      query: { fields: RelatedWorkItem.fields, expand: "state" },
    });

  const intakeEntries: PlaneApi["Service"]["intakeEntries"] = (input) =>
    send("intakeEntries", Page(IntakeEntry), {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/intake-issues/`,
      query: { per_page: PAGE, cursor: input.cursor },
    }).pipe(Effect.map(toPage));

  const intakeEntryPath = (input: { readonly projectId: string; readonly workItemId: string }) =>
    `projects/${encodeURIComponent(input.projectId)}/intake-issues/${encodeURIComponent(input.workItemId)}/`;

  const intakeEntry: PlaneApi["Service"]["intakeEntry"] = (input) =>
    send("intakeEntry", IntakeEntry, { method: "GET", path: intakeEntryPath(input) });

  const decideIntakeEntry: PlaneApi["Service"]["decideIntakeEntry"] = (input) =>
    send("decideIntakeEntry", Schema.Unknown, {
      method: "PATCH",
      path: intakeEntryPath(input),
      body: {
        status: input.status,
        ...(input.duplicateTo === undefined ? {} : { duplicate_to: input.duplicateTo }),
      },
    }).pipe(Effect.asVoid);

  const workItemPlacement: PlaneApi["Service"]["workItemPlacement"] = (input) =>
    send("workItemPlacement", WorkItemPlacement.schema, {
      method: "GET",
      path: `projects/${encodeURIComponent(input.projectId)}/work-items/${encodeURIComponent(input.workItemId)}/`,
      query: { fields: WorkItemPlacement.fields },
    });

  const labels: PlaneApi["Service"]["labels"] = (projectId) =>
    Effect.flatMap(storedSite("labels"), (site) =>
      keep(
        site,
        `labels ${projectId}`,
        paged((cursor) =>
          send("labels", Page(Label), {
            method: "GET",
            path: `projects/${encodeURIComponent(projectId)}/labels/`,
            query: { per_page: PAGE, cursor },
          }).pipe(Effect.map(toPage)),
        ).pipe(Effect.map((page) => ({ labels: page.items, truncated: page.truncated }))),
      ),
    );

  const members: PlaneApi["Service"]["members"] = Effect.flatMap(storedSite("members"), (site) =>
    keep(site, "members", send("members", Schema.Array(User), { method: "GET", path: "members/" })),
  );

  const createWorkItem: PlaneApi["Service"]["createWorkItem"] = (projectId, fields) =>
    send("createWorkItem", WorkItem, {
      method: "POST",
      path: `projects/${encodeURIComponent(projectId)}/work-items/`,
      body: fields,
    });

  const updateWorkItem: PlaneApi["Service"]["updateWorkItem"] = (projectId, workItemId, fields) =>
    send("updateWorkItem", Schema.Unknown, {
      method: "PATCH",
      path: `projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/`,
      body: fields,
    }).pipe(Effect.asVoid);

  const addComment: PlaneApi["Service"]["addComment"] = (projectId, workItemId, html) =>
    send("addComment", Schema.Unknown, {
      method: "POST",
      path: `projects/${encodeURIComponent(projectId)}/work-items/${encodeURIComponent(workItemId)}/comments/`,
      body: { comment_html: html },
      unconfirmed: "The comment may have been posted; check before posting it again.",
    }).pipe(Effect.asVoid);

  return PlaneApi.of({
    site: storedSite("site"),
    me,
    projects,
    project,
    forgetMetadata,
    listWorkItems,
    workItem,
    workItemRef,
    workItemDescription,
    comments,
    activities,
    activityValue,
    searchWorkItems,
    states,
    relations,
    relatedWorkItem,
    intakeEntries,
    intakeEntry,
    decideIntakeEntry,
    workItemPlacement,
    labels,
    members,
    createWorkItem,
    updateWorkItem,
    addComment,
  });
});

export const layer = Layer.effect(PlaneApi, make);
