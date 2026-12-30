/**
 * Deciding a pending Intake entry from a client (QM-637): what may be decided, the one decision an
 * entry has in flight, its outcome, and a comment on it nobody confirmed. Kept outside the panel,
 * because a decided entry stops resolving by its key and a panel can close while the tracker still
 * answers.
 */
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueUnavailableError,
  type IssueCommentInput,
  type IssueDecideIntakeInput,
  type IssueDetail,
  type IssueListEntry,
  type IssueRef,
  type IssueState,
} from "@t3tools/contracts/issue";
import {
  PLANE_KIND,
  planeIssueUrl,
  planeWorkspaceSlug,
} from "@t3tools/issue-tracker-plane/shared/issueUrl";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  beginIssueCommentPost,
  finishIssueCommentPost,
  issueCommentDraftAtom,
} from "../state/issues.ts";
import {
  isAtomCommandOutcomeUnknown,
  isEnvironmentRpcUnavailable,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "../state/runtime.ts";
import { localSnoozeDate } from "../state/threadSettled.ts";

export type PendingIssueDetail = IssueDetail & { readonly itemId: string };

/** An ordinary issue of the entry's own project. */
export type IssueDuplicateTarget = Pick<IssueListEntry, "key" | "displayKey" | "title" | "url">;

export type IssueIntakeChoice =
  | { readonly decision: "accept"; readonly state: string; readonly due?: string }
  | { readonly decision: "decline" }
  | { readonly decision: "duplicate"; readonly target: IssueDuplicateTarget };

export type IssueIntakeProgress =
  | { readonly phase: "idle" }
  | { readonly phase: "posting" | "deciding"; readonly choice: IssueIntakeChoice }
  | {
      readonly phase: "decided";
      readonly choice: IssueIntakeChoice;
      readonly entry: Pick<PendingIssueDetail, "itemId" | "key" | "displayKey" | "title" | "url">;
    };

/** A comment on a pending entry whose post nobody confirmed: the tracker may have kept it. */
export type IssueCommentDoubt = {
  /** The entry it was sent to. */
  readonly itemId: string;
  readonly body: string;
  /** The comments shown when it was sent; null when they could not be read. */
  readonly seen: ReadonlyArray<string> | null;
  /** Whether the entry's comments were read since. Only then can the viewer say it is not there. */
  readonly thread: "reading" | "read" | "unread";
};

const environmentPrefix = (environmentId: EnvironmentId) => `${JSON.stringify(environmentId)}:`;

/** One value per entry of an environment, kept while no panel shows it. */
function heldPerEntry<A>(initial: A, isInitial: (value: A) => boolean) {
  const held = Atom.make(new Map<string, A>()).pipe(Atom.keepAlive);
  const family = Atom.family((key: string) =>
    Atom.writable(
      (get) => get(held).get(key) ?? initial,
      (context, value: A) => {
        const next = new Map(context.get(held));
        if (isInitial(value)) next.delete(key);
        else next.set(key, value);
        context.set(held, next);
      },
    ),
  );
  return {
    atom: (environmentId: EnvironmentId, key: string) =>
      family(environmentPrefix(environmentId) + key),
    clear: (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
      const prefix = environmentPrefix(environmentId);
      const current = registry.get(held);
      const remaining = new Map([...current].filter(([key]) => !key.startsWith(prefix)));
      if (remaining.size !== current.size) registry.set(held, remaining);
    },
  };
}

const IDLE: IssueIntakeProgress = { phase: "idle" };
const progressPerEntry = heldPerEntry<IssueIntakeProgress>(
  IDLE,
  (progress) => progress.phase === "idle",
);
const doubtPerDraft = heldPerEntry<IssueCommentDoubt | null>(null, (doubt) => doubt === null);

export function issueIntakeProgressAtom(environmentId: EnvironmentId, reference: IssueRef) {
  const { projectId, tracker, scope, key } = reference;
  return progressPerEntry.atom(
    environmentId,
    JSON.stringify([projectId, tracker, scope.toLowerCase(), key]),
  );
}

/** Beside the draft it is about, so it follows an accepted entry to its own page (`issueDraftUrl`). */
export const issueCommentDoubtAtom = (environmentId: EnvironmentId, draftUrl: string) =>
  doubtPerDraft.atom(environmentId, draftUrl);

export function clearIssueIntakeEnvironment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) {
  progressPerEntry.clear(registry, environmentId);
  doubtPerDraft.clear(registry, environmentId);
}

/** Whether the viewer may decide this entry here; an older server never grants it. */
export function isDecidableIntake(
  detail: IssueDetail,
  canWrite: boolean,
): detail is PendingIssueDetail {
  return (
    detail.intakeStatus === "pending" &&
    detail.itemId !== undefined &&
    detail.writable &&
    detail.viewerPermissions.setState &&
    canWrite
  );
}

/**
 * Whether the viewer may comment on this entry here. Its ordinary `viewerPermissions.comment` is
 * false, so a client that cannot name the entry in its comment offers no composer.
 */
export function canCommentOnIntake(
  detail: IssueDetail,
  canWrite: boolean,
): detail is PendingIssueDetail {
  return (
    detail.intakeStatus === "pending" &&
    detail.itemId !== undefined &&
    detail.writable &&
    detail.capabilities.comment &&
    detail.viewerPermissions.intakeComment === true &&
    canWrite
  );
}

const isNamed = (state: IssueState, name: string) => state.name.trim().toLowerCase() === name;

export const acceptNeedsDue = (state: IssueState) => isNamed(state, "scheduled");

/** What was picked for an entry, before what the decision still needs is known. */
export type IssueIntakeQuestion =
  | { readonly decision: "accept"; readonly state: IssueState }
  | { readonly decision: "decline" }
  | { readonly decision: "duplicate" };

/** Today where the viewer is, written as a due date is. */
export const intakeToday = (now: Date = DateTime.toDate(DateTime.nowUnsafe())) =>
  localSnoozeDate(now);

/** The date a Scheduled question starts from: the entry's own, unless it has passed. */
export const intakeInitialDue = ({ targetDate }: Pick<IssueDetail, "targetDate">, today: string) =>
  targetDate != null && targetDate >= today ? targetDate : "";

/** The decision a question comes to with what was filled in; null while something is missing. */
export function intakeChoice(
  question: IssueIntakeQuestion,
  {
    due,
    today,
    target,
  }: {
    readonly due: string;
    readonly today: string;
    readonly target: IssueDuplicateTarget | null;
  },
): IssueIntakeChoice | null {
  switch (question.decision) {
    case "accept":
      if (!acceptNeedsDue(question.state))
        return { decision: "accept", state: question.state.name };
      return due >= today ? { decision: "accept", state: question.state.name, due } : null;
    case "decline":
      return { decision: "decline" };
    case "duplicate":
      return target === null ? null : { decision: "duplicate", target };
  }
}

/** The decision to make at once: accepting, with no date to ask for and no draft to settle. */
export function immediateIntakeChoice(
  question: IssueIntakeQuestion,
  draftBody: string,
): IssueIntakeChoice | null {
  return question.decision === "accept" &&
    !acceptNeedsDue(question.state) &&
    draftBody.trim().length === 0
    ? { decision: "accept", state: question.state.name }
    : null;
}

/** Backlog apart from the other destinations, which keep the tracker's order. */
export function intakeDestinations(states: ReadonlyArray<IssueState>) {
  const backlog = states.find((state) => isNamed(state, "backlog")) ?? null;
  return { backlog, others: states.filter((state) => state !== backlog) };
}

/** Ordinary issues of the entry's own project, which is all a duplicate can name. */
export function intakeDuplicateTargets(
  detail: IssueDetail,
  entries: ReadonlyArray<IssueListEntry>,
): ReadonlyArray<IssueListEntry> {
  return entries.filter(
    (entry) =>
      entry.tracker === detail.tracker &&
      entry.host.toLowerCase() === detail.host.toLowerCase() &&
      entry.scope.toLowerCase() === detail.scope.toLowerCase() &&
      entry.intakeStatus === undefined &&
      entry.stateGroup !== "triage" &&
      entry.key !== detail.key,
  );
}

export const trackerHasIntake = (tracker: IssueRef["tracker"]) => tracker === PLANE_KIND;

/**
 * The URL an issue's comment draft is kept under. Plane links a pending entry to its Intake and an
 * accepted one to its own page; both keep the draft under that page, so accepting an entry, here
 * or in Plane, never strands one.
 */
export function issueDraftUrl(
  { tracker, key }: Pick<IssueRef, "tracker" | "key">,
  issueUrl: string,
): string {
  if (!trackerHasIntake(tracker)) return issueUrl;
  const url = URL.parse(issueUrl);
  const slug = planeWorkspaceSlug(url?.pathname.split("/")[1] ?? "");
  return url === null || slug === null ? issueUrl : planeIssueUrl(url.origin, slug, key);
}

/** Plane lists a decided entry under its Intake's closed tab, not the tab a pending one links to. */
export function closedIntakeUrl(entryUrl: string): string {
  const url = URL.parse(entryUrl);
  if (url === null || !url.searchParams.has("currentTab")) return entryUrl;
  url.searchParams.set("currentTab", "closed");
  return url.href;
}

/** The outcome that stands in for an entry whose key no longer resolves; null while it does. */
export function closedIntake(progress: IssueIntakeProgress, detail: IssueDetail | null) {
  if (progress.phase !== "decided" || progress.choice.decision === "accept") return null;
  const stillShown =
    detail === null ||
    (detail.intakeStatus === "pending" && detail.itemId === progress.entry.itemId);
  return stillShown ? { choice: progress.choice, entry: progress.entry } : null;
}

type CommandFailure = Extract<AtomCommandResult<void, unknown>, { readonly _tag: "Failure" }>;

type SendIssueComment = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: IssueCommentInput;
}) => Promise<AtomCommandResult<void, unknown>>;
type ReadIssueThread = () => Promise<AtomCommandResult<IssueDetail, unknown>>;

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
const isIssueUnavailable = Schema.is(IssueUnavailableError);
const isIssueOperationError = Schema.is(IssueOperationError);

/**
 * Whether a failed comment is known not to be posted. Anything else, such as a timeout or a
 * gateway's 502, can hide one the tracker kept, so sending it again could post it twice.
 */
export function isIssueCommentRefused(failure: CommandFailure): boolean {
  if (isAtomCommandOutcomeUnknown(failure)) return false;
  const error = squashAtomCommandFailure(failure);
  return (
    isAuthorizationError(error) ||
    isEnvironmentRpcUnavailable(error) ||
    isIssueUnavailable(error) ||
    (isIssueOperationError(error) && error.reason !== undefined)
  );
}

/** Markdown read back from the tracker escapes and wraps what was sent. */
const comparable = (body: string) => body.replaceAll("\\", "").replace(/\s+/gu, " ").trim();

/** The viewer's own comment with the same words, not there when this one was sent. */
const isInThread = ({ itemId, body, seen }: IssueCommentDoubt, detail: IssueDetail) =>
  seen !== null &&
  detail.itemId === itemId &&
  detail.viewer !== null &&
  detail.comments.some(
    (comment) =>
      !seen.includes(comment.id) &&
      comment.author?.login === detail.viewer &&
      comparable(comment.body) === comparable(body),
  );

/** Reads the entry's comments again, and settles the doubt when the comment is among them. */
export async function checkIssueCommentDoubt(
  registry: AtomRegistry.AtomRegistry,
  {
    environmentId,
    draftUrl,
    readThread,
  }: {
    readonly environmentId: EnvironmentId;
    readonly draftUrl: string;
    readonly readThread: ReadIssueThread;
  },
): Promise<void> {
  const doubtAtom = issueCommentDoubtAtom(environmentId, draftUrl);
  const doubt = registry.get(doubtAtom);
  if (doubt === null || doubt.thread === "reading") return;
  const reading: IssueCommentDoubt = { ...doubt, thread: "reading" };
  registry.set(doubtAtom, reading);
  const read = await readThread();
  // Settled by the viewer meanwhile.
  if (registry.get(doubtAtom) !== reading) return;
  if (read._tag === "Failure" || read.value.commentsUnavailable === true) {
    registry.set(doubtAtom, { ...reading, thread: "unread" });
  } else if (isInThread(reading, read.value)) {
    dropIssueComment(registry, environmentId, draftUrl);
  } else {
    registry.set(doubtAtom, { ...reading, thread: "read" });
  }
}

/** Gives up the draft and any doubt about it: it is posted, or not wanted. */
export function dropIssueComment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  draftUrl: string,
) {
  registry.set(issueCommentDoubtAtom(environmentId, draftUrl), null);
  const draftAtom = issueCommentDraftAtom(environmentId, draftUrl);
  registry.set(draftAtom, { ...registry.get(draftAtom), body: "", posting: false });
}

/** The viewer read the comments and it is not there: the draft can be sent again, by hand. */
export function releaseIssueComment(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  draftUrl: string,
) {
  const doubtAtom = issueCommentDoubtAtom(environmentId, draftUrl);
  if (registry.get(doubtAtom)?.thread === "read") registry.set(doubtAtom, null);
}

/**
 * Sends a comment to the entry as it was shown: the server refuses it once the key names another.
 * A failure that is not a refusal leaves a doubt on the draft and reads the comments again.
 */
export async function postIntakeComment(
  registry: AtomRegistry.AtomRegistry,
  request: {
    readonly environmentId: EnvironmentId;
    readonly detail: PendingIssueDetail;
    readonly input: IssueCommentInput;
    readonly comment: SendIssueComment;
    readonly readThread: ReadIssueThread;
  },
): Promise<AtomCommandResult<void, unknown>> {
  const { environmentId, detail, input, readThread } = request;
  const posted = await request.comment({
    environmentId,
    input: { ...input, intakeItemId: detail.itemId },
  });
  if (posted._tag === "Failure" && !isIssueCommentRefused(posted)) {
    const draftUrl = issueDraftUrl(detail, detail.url);
    registry.set(issueCommentDoubtAtom(environmentId, draftUrl), {
      itemId: detail.itemId,
      body: input.body,
      seen:
        detail.commentsUnavailable === true ? null : detail.comments.map((comment) => comment.id),
      thread: "unread",
    });
    void checkIssueCommentDoubt(registry, { environmentId, draftUrl, readThread });
  }
  return posted;
}

export type IssueIntakeResult =
  /** Nothing was sent: the entry has a decision, or its draft is being posted or in doubt. */
  | { readonly status: "busy" }
  | { readonly status: "decided" }
  /** Nothing was decided and the draft is kept. */
  | { readonly status: "comment-failed"; readonly failure: CommandFailure }
  /** Nothing was decided, and the comment may be posted: it is not sent again until that is settled. */
  | { readonly status: "comment-unconfirmed"; readonly failure: CommandFailure }
  /** `commented`: the comment is posted and its draft gone, so another try sends no comment. */
  | {
      readonly status: "decision-failed";
      readonly failure: CommandFailure;
      readonly commented: boolean;
    };

/** Posts the entry's draft first when asked to, and decides only once that comment is in. */
export async function decideIssueIntake(
  registry: AtomRegistry.AtomRegistry,
  request: {
    readonly environmentId: EnvironmentId;
    readonly reference: IssueRef;
    readonly detail: PendingIssueDetail;
    readonly choice: IssueIntakeChoice;
    readonly postDraft: boolean;
    readonly comment: SendIssueComment;
    readonly readThread: ReadIssueThread;
    readonly decide: (value: {
      readonly environmentId: EnvironmentId;
      readonly input: IssueDecideIntakeInput;
    }) => Promise<AtomCommandResult<void, unknown>>;
  },
): Promise<IssueIntakeResult> {
  const { environmentId, reference, detail, choice, postDraft } = request;
  const progress = issueIntakeProgressAtom(environmentId, reference);
  const draftUrl = issueDraftUrl(detail, detail.url);
  const draftAtom = issueCommentDraftAtom(environmentId, draftUrl);
  if (registry.get(progress).phase !== "idle" || registry.get(draftAtom).posting) {
    return { status: "busy" };
  }

  if (postDraft) {
    if (registry.get(issueCommentDoubtAtom(environmentId, draftUrl)) !== null) {
      return { status: "busy" };
    }
    const pending = beginIssueCommentPost(registry, draftAtom);
    if (pending === null) return { status: "busy" };
    registry.set(progress, { phase: "posting", choice });
    const posted = await postIntakeComment(registry, {
      environmentId,
      detail,
      input: {
        ...reference,
        body: pending.body,
        ...(detail.commentAudiences === true ? { audience: pending.audience } : {}),
      },
      comment: request.comment,
      readThread: request.readThread,
    });
    finishIssueCommentPost(registry, draftAtom, pending, posted._tag === "Success");
    if (posted._tag === "Failure") {
      registry.set(progress, IDLE);
      return {
        status: isIssueCommentRefused(posted) ? "comment-failed" : "comment-unconfirmed",
        failure: posted,
      };
    }
  }

  registry.set(progress, { phase: "deciding", choice });
  const decided = await request.decide({
    environmentId,
    input: {
      ...reference,
      itemId: detail.itemId,
      decision: choice.decision,
      ...(choice.decision === "accept"
        ? { state: choice.state, ...(choice.due === undefined ? {} : { due: choice.due }) }
        : {}),
      ...(choice.decision === "duplicate" ? { target: choice.target.key } : {}),
    },
  });
  if (decided._tag === "Failure") {
    registry.set(progress, IDLE);
    return { status: "decision-failed", failure: decided, commented: postDraft };
  }
  const { itemId, key, displayKey, title, url } = detail;
  registry.set(progress, {
    phase: "decided",
    choice,
    entry: { itemId, key, displayKey, title, url },
  });
  return { status: "decided" };
}
