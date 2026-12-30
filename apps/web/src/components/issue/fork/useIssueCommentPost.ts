import { RegistryContext } from "@effect/atom-react";
import {
  canCommentOnIntake,
  isIssueCommentRefused,
  postIntakeComment,
} from "@t3tools/client-runtime/fork/issueIntake";
import { executeAtomQuery, type AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueCommentInput, IssueDetail, IssueRef } from "@t3tools/contracts/issue";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useContext } from "react";

import { issueEnvironment } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";

/** Reads the issue past every shared copy, as after a write whose answer was lost. */
export function readIssueAgain(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: IssueRef,
) {
  const detailAtom = issueEnvironment.detail({ environmentId, input: reference });
  issueEnvironment.oweDetailRefresh(registry, detailAtom);
  return executeAtomQuery(registry, detailAtom, { refresh: true, reportFailure: false });
}

/** The composer's comment command, which names a pending Intake entry it is sent to (QM-637). */
export function useIssueCommentPost(reference: IssueRef, detail: IssueDetail) {
  const registry = useContext(RegistryContext);
  const comment = useAtomCommand(issueEnvironment.comment, { reportFailure: false });
  return {
    comment: (value: {
      readonly environmentId: EnvironmentId;
      readonly input: IssueCommentInput;
    }): Promise<AtomCommandResult<void, unknown>> =>
      canCommentOnIntake(detail, true)
        ? postIntakeComment(registry, {
            ...value,
            detail,
            comment,
            readThread: () => readIssueAgain(registry, value.environmentId, reference),
          })
        : comment(value),
    /** `IssueCommentGate` says so in the composer's place. */
    isUnconfirmed: (result: AtomCommandResult<void, unknown>) =>
      detail.intakeStatus === "pending" &&
      result._tag === "Failure" &&
      !isIssueCommentRefused(result),
  };
}
