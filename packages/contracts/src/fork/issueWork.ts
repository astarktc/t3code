/**
 * Work-picture fields of a tracker listing (QM-564), spread into `IssueSummary` and
 * `IssueListInput` in `../issue.ts`. Absent means unavailable (older server, or a tracker that
 * does not report it); `null` means the tracker reports none.
 */
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

export const IssuePriority = Schema.Literals(["urgent", "high", "medium", "low", "none"]);
export type IssuePriority = typeof IssuePriority.Type;

export const IssueStateGroup = Schema.Literals([
  "backlog",
  "unstarted",
  "started",
  "completed",
  "cancelled",
  "triage",
]);
export type IssueStateGroup = typeof IssueStateGroup.Type;

/** `YYYY-MM-DD`, a day on the calendar with no time zone. */
export const IssueCalendarDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u));
export type IssueCalendarDate = typeof IssueCalendarDate.Type;

/** Upstream summary fields the tracker answered unresolved, so their value is not the truth. */
export const IssueUnavailableField = Schema.Literals(["state", "labels", "assignees", "author"]);
export type IssueUnavailableField = typeof IssueUnavailableField.Type;

export const IssueParentRef = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  /** Null when the parent's project is not one this account can see. */
  key: Schema.NullOr(TrimmedNonEmptyString),
});
export type IssueParentRef = typeof IssueParentRef.Type;

/** Another issue a relation names; key and title stay null where they could not be read. */
export const IssueRelationRef = Schema.Struct({
  itemId: TrimmedNonEmptyString,
  key: Schema.NullOr(TrimmedNonEmptyString),
  title: Schema.NullOr(TrimmedNonEmptyString),
  stateGroup: Schema.optionalKey(IssueStateGroup),
});
export type IssueRelationRef = typeof IssueRelationRef.Type;

export const IssueBlockers = Schema.Struct({
  blockedBy: Schema.Array(IssueRelationRef),
  blocking: Schema.Array(IssueRelationRef),
});
export type IssueBlockers = typeof IssueBlockers.Type;

export const FORK_ISSUE_SUMMARY_FIELDS = {
  /** The tracker's own id, unchanged by renames; identity is tracker, host, scope and this. */
  itemId: Schema.optionalKey(TrimmedNonEmptyString),
  parent: Schema.optionalKey(Schema.NullOr(IssueParentRef)),
  priority: Schema.optionalKey(IssuePriority),
  stateGroup: Schema.optionalKey(IssueStateGroup),
  startDate: Schema.optionalKey(Schema.NullOr(IssueCalendarDate)),
  targetDate: Schema.optionalKey(Schema.NullOr(IssueCalendarDate)),
  unavailableFields: Schema.optionalKey(Schema.Array(IssueUnavailableField)),
  /**
   * A proposal waiting in the tracker's Intake, not a work item: read-only, no workflow. Accepted
   * entries are ordinary work items and never carry it.
   */
  intakeStatus: Schema.optionalKey(Schema.Literals(["pending"])),
  /** Read only for a detail that asks for them (`IssueDetailInput.blockers`). */
  blockers: Schema.optionalKey(IssueBlockers),
};

export const FORK_ISSUE_DETAIL_INPUT_FIELDS = {
  /** Also read what blocks the issue and what it blocks: extra tracker reads, so opt-in. */
  blockers: Schema.optionalKey(Schema.Boolean),
};

export const FORK_ISSUE_LIST_INPUT_FIELDS = {
  /**
   * Lists the tracker's pending Intake entries instead of its work items, read-only. Scopes of a
   * tracker without an Intake are left out.
   */
  intake: Schema.optionalKey(Schema.Literals(["pending"])),
  /**
   * Reads only these of the scopes the listing would read anyway, compared case aside. Never
   * adds a scope: one no binding reads is left out, not read.
   */
  scopes: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(200))).check(
      Schema.isMaxLength(250),
    ),
  ),
};

/**
 * Whether the issue takes writes here: never a pending Intake entry, which the tracker refuses
 * until it is accepted. For surfaces that report `writable` without the viewer's permissions.
 */
export const issueTakesWrites = (detail: {
  readonly writable: boolean;
  readonly intakeStatus?: "pending" | undefined;
}) => detail.writable && detail.intakeStatus === undefined;

/** Whether a listing that names `scopes` reads `scope`; one that names none reads every scope. */
export function issueListReadsScope(
  input: { readonly scopes?: ReadonlyArray<string> | undefined },
  scope: string,
): boolean {
  if (input.scopes === undefined) return true;
  const wanted = scope.trim().toLowerCase();
  return input.scopes.some((named) => named.trim().toLowerCase() === wanted);
}
