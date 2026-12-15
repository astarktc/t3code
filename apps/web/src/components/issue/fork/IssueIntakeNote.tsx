import type { IssueDetail } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";

/** Marks a pending Intake entry (QM-550): a proposal to read, not a work item to move. */
export function IssueIntakeNote({
  detail,
}: {
  readonly detail: Pick<IssueDetail, "intakeStatus">;
}) {
  const gt = useGT();
  if (detail.intakeStatus !== "pending") return null;
  return (
    <span data-testid="issue-intake-pending">{gt`Pending in Intake · read-only proposal`}</span>
  );
}
