/**
 * The wire's flat Intake decision (QM-637) as the one its kind needs: a missing part is refused
 * before the tracker is asked, and a part another kind uses never reaches it.
 */
import { IssueOperationError, type IssueDecideIntakeInput } from "@t3tools/contracts/issue";
import type { IssueIntakeResolution } from "@t3tools/source-control-core/server/IssueTracker";
import * as Effect from "effect/Effect";

export function intakeResolutionOf(
  input: Pick<IssueDecideIntakeInput, "decision" | "state" | "due" | "target">,
): Effect.Effect<IssueIntakeResolution, IssueOperationError> {
  const missing = (detail: string) =>
    Effect.fail(new IssueOperationError({ operation: "decideIntake", detail }));
  switch (input.decision) {
    case "accept":
      return input.state === undefined
        ? missing("Choose the state to accept this proposal into.")
        : Effect.succeed({ decision: "accept", state: input.state, due: input.due });
    case "decline":
      return Effect.succeed({ decision: "decline" });
    case "duplicate":
      return input.target === undefined
        ? missing("Choose the work item this proposal duplicates.")
        : Effect.succeed({ decision: "duplicate", target: input.target });
  }
}
