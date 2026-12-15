/**
 * Which listing a scope answers (QM-564): its work items, or with `intake` its pending Intake
 * entries. Null leaves the scope out: a tracker without an Intake has no entries to list.
 */
import type { IssueListInput } from "@t3tools/contracts/issue";
import type { IssueTrackerApi } from "@t3tools/source-control-core/server/IssueTracker";

export function issueListing(
  input: Pick<IssueListInput, "intake">,
  api: IssueTrackerApi,
): IssueTrackerApi["listIssues"] | null {
  if (input.intake === undefined) return api.listIssues;
  return api.listIntake ?? null;
}
