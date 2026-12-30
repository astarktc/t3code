import type { IssueDetail } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";

/** Marks a pending Intake entry (QM-550): a proposal, not a work item to move. */
export function IssueIntakeNote({
  detail,
  decidable = false,
}: {
  readonly detail: Pick<IssueDetail, "intakeStatus">;
  /** Whether it can be decided where this is shown (QM-637). */
  readonly decidable?: boolean;
}) {
  const gt = useGT();
  if (detail.intakeStatus !== "pending") return null;
  return (
    <span data-testid="issue-intake-pending">
      {decidable ? gt`Proposal, not a work item yet` : gt`Pending in Intake · read-only proposal`}
    </span>
  );
}
