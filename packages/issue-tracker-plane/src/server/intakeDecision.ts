/**
 * Deciding a pending Intake entry (QM-637), against Plane CE v1.5.0. Its PATCH answers 200 to an
 * account that may not decide and changes no status, but would still move the item in the same body,
 * and the ordinary work-item PATCH moves an item still in triage. So the decision goes alone, is read
 * back, and only a confirmed acceptance is followed by the move. No write is ever sent twice.
 */
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type {
  IssueIntakeResolution,
  IssueTrackerError,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as PlaneApi from "./PlaneApi.ts";

export const INTAKE_PENDING = -2;
const STATUS = { accept: 1, decline: -1, duplicate: 2 } as const;
const DECIDED = new Map([
  [-1, "declined"],
  [0, "snoozed"],
  [1, "accepted"],
  [2, "marked as a duplicate"],
]);

const failed = (detail: string, cause?: unknown) =>
  PlaneApi.fail("decideIntake", "failed", detail, { cause });

/** A day past its month's end reads back as another one. */
const isCalendarDay = (day: string) =>
  Option.exists(
    DateTime.make(`${day}T00:00:00Z`),
    (date) => DateTime.formatIsoDateUtc(date) === day,
  );

/** What the decision writes, every name in it already resolved to an id of this project. */
type Plan =
  | { readonly decision: "accept"; readonly state: PlaneApi.PlaneState; readonly due?: string }
  | { readonly decision: "decline" }
  | {
      readonly decision: "duplicate";
      readonly target: { readonly id: string; readonly key: string };
    };

export const make = Effect.gen(function* () {
  const plane = yield* PlaneApi.PlaneApi;
  // Two windows deciding one entry: the second reads what the first left.
  const turn = yield* Semaphore.make(1);

  /** Sends the decision, and succeeds once Plane reads back as having kept it. */
  const settle = Effect.fn("PlaneIntake.settle")(function* (
    key: string,
    ref: { readonly projectId: string; readonly workItemId: string },
    plan: Plan,
  ) {
    const status = STATUS[plan.decision];
    const sent = yield* plane
      .decideIntakeEntry({
        ...ref,
        status,
        ...(plan.decision === "duplicate" ? { duplicateTo: plan.target.id } : {}),
      })
      .pipe(Effect.result);
    // Any other failure (a timeout, a gateway's 502) can hide a write that landed.
    if (sent._tag === "Failure" && sent.failure.reason !== "failed") return yield* sent.failure;
    const kept = yield* plane
      .intakeEntry(ref)
      .pipe(
        Effect.mapError((error) =>
          failed(
            `The decision on ${key} could not be confirmed and may have been saved: ${error.detail} Refresh before deciding again.`,
            error,
          ),
        ),
      );
    if (kept.status === INTAKE_PENDING) {
      return yield* failed(
        sent._tag === "Failure"
          ? `${key} is still pending: ${sent.failure.detail}`
          : `${key} is still pending: Plane ignored the decision. This account probably is not a project admin, which deciding Intake entries takes.`,
        sent._tag === "Failure" ? sent.failure : undefined,
      );
    }
    if (kept.status !== status) {
      return yield* failed(`${key} was ${DECIDED.get(kept.status) ?? "decided"} by someone else.`);
    }
    if (plan.decision === "duplicate" && kept.duplicate_to !== plan.target.id) {
      return yield* failed(
        `${key} was marked as a duplicate, but Plane did not keep ${plan.target.key} as its original. Set it in Plane.`,
      );
    }
  });

  /** Puts an accepted item where it was asked for, unless accepting already did. */
  const place = Effect.fn("PlaneIntake.place")(function* (
    key: string,
    ref: { readonly projectId: string; readonly workItemId: string },
    plan: Extract<Plan, { decision: "accept" }>,
  ) {
    const placed = (item: PlaneApi.PlaneWorkItemPlacement) =>
      item.state === plan.state.id && (plan.due === undefined || item.target_date === plan.due);
    const accepted = yield* plane.workItemPlacement(ref).pipe(Effect.orElseSucceed(() => null));
    if (accepted !== null && placed(accepted)) return;
    const moved = yield* plane
      .updateWorkItem(ref.projectId, ref.workItemId, {
        state: plan.state.id,
        ...(plan.due === undefined ? {} : { target_date: plan.due }),
      })
      .pipe(Effect.result);
    const settled = yield* plane.workItemPlacement(ref).pipe(Effect.result);
    if (settled._tag === "Success" && placed(settled.success)) return;
    const cause =
      moved._tag === "Failure"
        ? moved.failure
        : settled._tag === "Failure"
          ? settled.failure
          : undefined;
    const wanted = `${plan.state.name}${plan.due === undefined ? "" : `, due ${plan.due}`}`;
    return yield* failed(
      `${key} was accepted, but moving it to ${wanted} could not be confirmed: ${cause?.detail ?? "Plane did not keep the change."} It is an ordinary work item now; check its state there.`,
      cause,
    );
  });

  const planned = Effect.fn("PlaneIntake.planned")(function* (
    project: PlaneApi.PlaneProject,
    destinations: Effect.Effect<ReadonlyArray<PlaneApi.PlaneState>, IssueTrackerError>,
    targetItem: (
      key: string,
    ) => Effect.Effect<{ readonly id: string; readonly key: string }, IssueTrackerError>,
    resolution: IssueIntakeResolution,
  ): Effect.fn.Return<Plan, IssueTrackerError> {
    switch (resolution.decision) {
      case "accept": {
        const { due } = resolution;
        const state = (yield* destinations).find((known) => known.name === resolution.state);
        if (state === undefined) {
          return yield* failed(
            `Plane project ${project.identifier} has no state "${resolution.state}".`,
          );
        }
        if (due === undefined && state.name.trim().toLowerCase() === "scheduled") {
          return yield* failed("A Scheduled work item needs a date.");
        }
        if (due !== undefined && !isCalendarDay(due)) {
          return yield* failed(`${due} is not a calendar date.`);
        }
        return { decision: "accept", state, ...(due === undefined ? {} : { due }) };
      }
      case "decline":
        return resolution;
      case "duplicate":
        return { decision: "duplicate", target: yield* targetItem(resolution.target) };
    }
  });

  /**
   * The pending entry a write names, by the item id its panel showed: the key alone can name another
   * item since, as when the project is bound to another workspace.
   */
  const requirePending = Effect.fn("PlaneIntake.requirePending")(function* (
    operation: string,
    input: {
      /** `QM-549`, already known to belong to `project`. */
      readonly key: string;
      readonly itemId: string;
      readonly project: PlaneApi.PlaneProject;
    },
  ) {
    const { key, project, itemId } = input;
    const ref = { projectId: project.id, workItemId: itemId };
    const refused = (detail: string) => PlaneApi.fail(operation, "not-found", detail);
    const another = refused(`${key} is not the proposal that was shown. Refresh and try again.`);
    const entry = yield* plane
      .intakeEntry(ref)
      .pipe(Effect.mapError((error) => (error.reason === "not-found" ? another : error)));
    if (
      entry.issue !== itemId ||
      `${project.identifier}-${entry.issue_detail.sequence_id}`.toUpperCase() !== key
    ) {
      return yield* another;
    }
    if (entry.status !== INTAKE_PENDING) {
      return yield* refused(
        `${key} is no longer pending: it was already ${DECIDED.get(entry.status) ?? "decided"}.`,
      );
    }
    return ref;
  });

  const decide = Effect.fn("PlaneIntake.decide")(function* (input: {
    /** `QM-549`, already known to belong to `project`. */
    readonly key: string;
    readonly itemId: string;
    readonly project: PlaneApi.PlaneProject;
    readonly resolution: IssueIntakeResolution;
    /** The project's workflow states, triage left out. */
    readonly destinations: Effect.Effect<ReadonlyArray<PlaneApi.PlaneState>, IssueTrackerError>;
    /** An ordinary work item of the same project. */
    readonly targetItem: (
      key: string,
    ) => Effect.Effect<{ readonly id: string; readonly key: string }, IssueTrackerError>;
  }) {
    const { key, project } = input;
    yield* Effect.gen(function* () {
      const plan = yield* planned(project, input.destinations, input.targetItem, input.resolution);
      const ref = yield* requirePending("decideIntake", input);
      // A client that leaves between the two writes must not leave the item half placed.
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* settle(key, ref, plan);
          if (plan.decision === "accept") yield* place(key, ref, plan);
        }),
      );
    }).pipe(turn.withPermit);
  });

  return { decide, requirePending };
});
