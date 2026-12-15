import type { IssueDetail } from "@t3tools/contracts/issue";
import type { IssueUnavailableField } from "@t3tools/contracts/fork/issueWork";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

/**
 * An empty field as the panel shows it: upstream's "None" (`children`) when the tracker says
 * there is none, "Unavailable" when it could not say (QM-564 `unavailableFields`).
 */
export function IssueFieldEmpty({
  detail,
  field,
  children,
}: {
  readonly detail: Pick<IssueDetail, "unavailableFields">;
  readonly field: IssueUnavailableField;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return detail.unavailableFields?.includes(field) ? gt`Unavailable` : children;
}
