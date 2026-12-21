import type { IssueParentResolution } from "@t3tools/client-runtime/fork/issueWorkPicture";
import type { IssueListEntry } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";
import { cn } from "~/lib/utils";

export function HomeFacts({
  item,
  parent,
  detail = false,
}: {
  item: IssueListEntry;
  parent?: IssueParentResolution | undefined;
  detail?: boolean;
}) {
  const gt = useGT();
  const priority = {
    urgent: gt`Urgent`,
    high: gt`High`,
    medium: gt`Medium`,
    low: gt`Low`,
    none: gt`No priority`,
  };
  const unavailable = gt`Unavailable`;
  const day = (value: string | null | undefined) =>
    value === undefined ? unavailable : (value ?? gt`Not set`);
  return (
    <>
      {parent?.kind === "listed" && <span>{gt`Parent: ${{ key: parent.entry.key }}`}</span>}
      {parent?.kind === "outside" && (
        <span>
          {gt`Parent outside this view`}
          {parent.key && ` · ${parent.key}`}
        </span>
      )}
      {parent?.kind === "unknown" && (detail || item.parent) && (
        <span>
          {gt`Parent unknown`}
          {parent.key && ` · ${parent.key}`}
        </span>
      )}
      {detail && parent?.kind === "none" && <span>{gt`No parent`}</span>}
      {(detail || (item.priority && item.priority !== "none")) && (
        <span
          className={cn(
            "font-medium",
            item.priority === "urgent" && "text-destructive",
            item.priority === "high" && "text-foreground",
          )}
        >
          {item.priority ? priority[item.priority] : gt`Priority unavailable`}
        </span>
      )}
      {(detail || item.startDate) && <span>{gt`Start: ${{ date: day(item.startDate) }}`}</span>}
      {(detail || item.targetDate) && <span>{gt`Target: ${{ date: day(item.targetDate) }}`}</span>}
      {item.unavailableFields?.includes("labels") && <span>{gt`Labels unavailable`}</span>}
      {detail && item.unavailableFields?.includes("assignees") && (
        <span>{gt`Assignees unavailable`}</span>
      )}
      {detail && item.unavailableFields?.includes("author") && (
        <span>{gt`Author unavailable`}</span>
      )}
    </>
  );
}
