/**
 * A detail that asks for blockers (QM-564) is a different read from a plain one: it is cached
 * under its own key, so a cheap status read never answers with or for an enriched one, and a
 * write drops both.
 */
import type { IssueDetailInput } from "@t3tools/contracts/issue";
import type { ForkIssueReadOptions } from "@t3tools/source-control-core/server/IssueTracker";

const WITH_BLOCKERS = " +blockers";

export const detailReadKey = (key: string, input: Pick<IssueDetailInput, "blockers">) =>
  input.blockers === true ? `${key}${WITH_BLOCKERS}` : key;

export const detailReadKeys = (key: string) => [key, `${key}${WITH_BLOCKERS}`];

export const detailReadOptions = (
  input: Pick<IssueDetailInput, "blockers">,
): ForkIssueReadOptions => (input.blockers === true ? { blockers: true } : {});
