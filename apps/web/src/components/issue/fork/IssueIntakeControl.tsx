import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  acceptNeedsDue,
  canCommentOnIntake,
  decideIssueIntake,
  immediateIntakeChoice,
  intakeDestinations,
  isDecidableIntake,
  issueCommentDoubtAtom,
  issueDraftUrl,
  issueIntakeProgressAtom,
  type IssueIntakeChoice,
  type IssueIntakeProgress,
  type IssueIntakeQuestion,
  type PendingIssueDetail,
} from "@t3tools/client-runtime/fork/issueIntake";
import { issueCommentDraftAtom } from "@t3tools/client-runtime/state/issues";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail, IssueRef, IssueState } from "@t3tools/contracts/issue";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, CircleSlashIcon, CopyIcon } from "lucide-react";
import { useContext, useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";

import { readableFailure } from "../../pullRequest/pullRequestDetail.logic";
import { Button } from "../../ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../../ui/menu";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { issueStatePresentation } from "../issuePresentation";
import { IssueIntakeDialog } from "./IssueIntakeDialog";
import { readIssueAgain } from "./useIssueCommentPost";

/** The state control of a pending Intake entry (QM-637); any other issue keeps `children`. */
export function IssueIntakeControl({
  environmentId,
  reference,
  detail,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: IssueDetail;
  readonly children: ReactNode;
}) {
  const canWrite = useAtomValue(issueEnvironment.decideIntake.permissionAtom(environmentId));
  if (!isDecidableIntake(detail, canWrite)) return children;
  return (
    <PendingIntakeControl
      // A question asked about one entry must never be answered for another.
      key={JSON.stringify([environmentId, reference.projectId, detail.url, detail.itemId])}
      environmentId={environmentId}
      reference={reference}
      detail={detail}
    />
  );
}

function PendingIntakeControl({
  environmentId,
  reference,
  detail,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: PendingIssueDetail;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const progress = useAtomValue(issueIntakeProgressAtom(environmentId, reference));
  const draftUrl = issueDraftUrl(detail, detail.url);
  const draftAtom = issueCommentDraftAtom(environmentId, draftUrl);
  const draft = useAtomValue(draftAtom);
  const unconfirmed = useAtomValue(issueCommentDoubtAtom(environmentId, draftUrl)) !== null;
  const canComment = useAtomValue(issueEnvironment.comment.permissionAtom(environmentId));
  const comment = useAtomCommand(issueEnvironment.comment, { reportFailure: false });
  const decide = useAtomCommand(issueEnvironment.decideIntake, { reportFailure: false });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [question, setQuestion] = useState<IssueIntakeQuestion | null>(null);
  const [commented, setCommented] = useState(false);

  const run = async (choice: IssueIntakeChoice, postDraft: boolean) => {
    const result = await decideIssueIntake(registry, {
      environmentId,
      reference,
      detail,
      choice,
      postDraft,
      comment,
      readThread: () => readIssueAgain(registry, environmentId, reference),
      decide,
    });
    if (result.status === "busy") return;
    refreshIssueLists(environmentId);
    if (result.status === "decided") {
      setQuestion(null);
      return;
    }
    if (result.status === "decision-failed" && result.commented) setCommented(true);
    // Out of the way of the activity and the question that has taken the composer's place.
    if (result.status === "comment-unconfirmed") setQuestion(null);
    toastManager.add({
      type: "error",
      title:
        result.status === "comment-failed"
          ? m(msg("The comment could not be posted, so nothing was decided"))
          : result.status === "comment-unconfirmed"
            ? m(msg("The comment could not be confirmed, so nothing was decided"))
            : result.commented
              ? m(msg("Your comment was posted, but the decision did not complete"))
              : m(msg("The decision did not complete")),
      description: readableFailure(
        squashAtomCommandFailure(result.failure),
        m(msg("The tracker refused it.")),
      ),
    });
  };

  const ask = (next: IssueIntakeQuestion) => {
    const immediate = immediateIntakeChoice(next, registry.get(draftAtom).body);
    if (immediate !== null) {
      void run(immediate, false);
      return;
    }
    setCommented(false);
    setQuestion(next);
  };

  const current = issueStatePresentation(detail.state);
  const { backlog, others } = intakeDestinations(detail.states);
  const destination = (state: IssueState, label: string) => {
    const presentation = issueStatePresentation(state);
    return (
      <MenuItem key={state.name} onClick={() => ask({ decision: "accept", state })}>
        <presentation.Icon
          aria-hidden
          className={cn("size-3.5 shrink-0", presentation.toneClassName)}
        />
        {label}
      </MenuItem>
    );
  };

  if (progress.phase === "decided") {
    return (
      <span role="status" className="shrink-0 font-medium">
        {progress.choice.decision === "accept"
          ? gt`Accepted into ${{ state: progress.choice.state }}`
          : progress.choice.decision === "decline"
            ? gt`Declined`
            : gt`Marked as duplicate`}
      </span>
    );
  }
  const running = progress.phase !== "idle";
  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              ref={triggerRef}
              size="xs"
              variant="outline"
              aria-label={running ? undefined : gt`Issue state, ${{ state: current.label }}`}
              disabled={running || draft.posting}
            />
          }
        >
          {running ? (
            <Spinner size="sm" aria-hidden />
          ) : (
            <current.Icon aria-hidden className={cn("size-3.5 shrink-0", current.toneClassName)} />
          )}
          {running ? <IntakeProgressLabel progress={progress} /> : current.label}
          <ChevronDownIcon aria-hidden className="size-3" />
        </MenuTrigger>
        <MenuPopup align="end">
          {backlog === null
            ? null
            : destination(backlog, gt`Accept into ${{ state: backlog.name }}`)}
          {others.length === 0 ? null : (
            <MenuGroup>
              <MenuGroupLabel>{gt`Accept into`}</MenuGroupLabel>
              {others.map((state) =>
                destination(state, acceptNeedsDue(state) ? `${state.name}…` : state.name),
              )}
            </MenuGroup>
          )}
          {detail.states.length === 0 ? null : <MenuSeparator />}
          <MenuItem onClick={() => ask({ decision: "duplicate" })}>
            <CopyIcon aria-hidden className="size-3.5 shrink-0" />
            {gt`Mark as duplicate…`}
          </MenuItem>
          <MenuItem variant="destructive" onClick={() => ask({ decision: "decline" })}>
            <CircleSlashIcon aria-hidden className="size-3.5 shrink-0" />
            {gt`Decline…`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <IssueIntakeDialog
        environmentId={environmentId}
        reference={reference}
        detail={detail}
        question={question}
        draftBody={draft.body}
        canComment={canCommentOnIntake(detail, canComment)}
        unconfirmed={unconfirmed}
        commented={commented}
        running={running}
        triggerRef={triggerRef}
        onDecide={(choice, postDraft) => void run(choice, postDraft)}
        onClose={() => setQuestion(null)}
      />
    </>
  );
}

function IntakeProgressLabel({ progress }: { readonly progress: IssueIntakeProgress }) {
  const gt = useGT();
  if (progress.phase === "posting") return gt`Posting comment…`;
  if (progress.phase !== "deciding") return null;
  switch (progress.choice.decision) {
    case "accept":
      return gt`Accepting…`;
    case "decline":
      return gt`Declining…`;
    case "duplicate":
      return gt`Marking as duplicate…`;
  }
}
