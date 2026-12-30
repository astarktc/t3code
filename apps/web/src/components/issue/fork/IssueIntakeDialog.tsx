import {
  acceptNeedsDue,
  intakeChoice,
  intakeInitialDue,
  intakeToday,
  type IssueDuplicateTarget,
  type IssueIntakeChoice,
  type IssueIntakeQuestion,
  type PendingIssueDetail,
} from "@t3tools/client-runtime/fork/issueIntake";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueRef } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";
import { useId, useState, type RefObject } from "react";

import { textDirection } from "~/textDirection";

import { Button } from "../../ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Label } from "../../ui/label";
import { IssueDuplicatePicker } from "./IssueDuplicatePicker";

interface IntakeQuestionProps {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: PendingIssueDetail;
  readonly draftBody: string;
  readonly canComment: boolean;
  /** The draft may be posted already, so it is not offered for posting here. */
  readonly unconfirmed: boolean;
  /** A try at this question already posted the comment. */
  readonly commented: boolean;
  readonly running: boolean;
  readonly onDecide: (choice: IssueIntakeChoice, postDraft: boolean) => void;
  readonly onClose: () => void;
}

export function IssueIntakeDialog({
  question,
  triggerRef,
  ...props
}: IntakeQuestionProps & {
  readonly question: IssueIntakeQuestion | null;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <Dialog
      open={question !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-md" finalFocus={triggerRef}>
        {question === null ? null : <IntakeQuestion question={question} {...props} />}
      </DialogPopup>
    </Dialog>
  );
}

function IntakeQuestion({
  environmentId,
  reference,
  detail,
  question,
  draftBody,
  canComment,
  unconfirmed,
  commented,
  running,
  onDecide,
  onClose,
}: IntakeQuestionProps & { readonly question: IssueIntakeQuestion }) {
  const gt = useGT();
  const dueId = useId();
  const today = intakeToday();
  const [due, setDue] = useState(intakeInitialDue(detail, today));
  const [target, setTarget] = useState<IssueDuplicateTarget | null>(null);
  const needsDue = question.decision === "accept" && acceptNeedsDue(question.state);
  const hasDraft = draftBody.trim().length > 0;
  const canPost = canComment && !unconfirmed;
  const choice = intakeChoice(question, { due, today, target });
  const copy = {
    accept: {
      title:
        question.decision === "accept" ? gt`Accept into ${{ state: question.state.name }}?` : "",
      action: gt({ context: "verb, accepts a proposal" })`Accept`,
      withComment: gt`Post comment and accept`,
      withoutComment: gt`Accept without posting`,
    },
    decline: {
      title: gt`Decline this proposal?`,
      action: gt({ context: "verb, declines a proposal" })`Decline`,
      withComment: gt`Post comment and decline`,
      withoutComment: gt`Decline without posting`,
    },
    duplicate: {
      title: gt`Mark as duplicate?`,
      action: gt`Mark as duplicate`,
      withComment: gt`Post comment and mark as duplicate`,
      withoutComment: gt`Mark as duplicate without posting`,
    },
  }[question.decision];
  const disabled = running || choice === null;
  const decide = (postDraft: boolean) => {
    if (choice !== null && !running) onDecide(choice, postDraft);
  };
  const decisionVariant = question.decision === "decline" ? "destructive" : "default";

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        // With a draft, Enter would have to guess whether to post it.
        if (!hasDraft) decide(false);
      }}
    >
      <DialogHeader>
        <DialogTitle>{copy.title}</DialogTitle>
        <DialogDescription>
          <bdi>{detail.displayKey}</bdi> ·{" "}
          <bdi dir={textDirection(detail.title)}>{detail.title}</bdi>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {question.decision === "decline" ? (
          <p className="text-sm">{gt`It leaves Intake and does not become a work item.`}</p>
        ) : null}
        {needsDue ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={dueId}>
              {gt({ context: "calendar date an issue is scheduled for" })`Scheduled for`}
            </Label>
            <Input
              id={dueId}
              nativeInput
              type="date"
              required
              min={today}
              value={due}
              disabled={running}
              onChange={(event) => setDue(event.target.value)}
            />
          </div>
        ) : null}
        {question.decision === "duplicate" ? (
          <IssueDuplicatePicker
            environmentId={environmentId}
            reference={reference}
            detail={detail}
            target={target}
            disabled={running}
            onSelect={setTarget}
          />
        ) : null}
        {hasDraft ? (
          <section
            aria-label={unconfirmed ? gt`Unconfirmed comment` : gt`Your unsent comment`}
            className="space-y-1.5 text-sm"
          >
            <p className="text-muted-foreground">
              {unconfirmed
                ? gt`This comment may already be posted. Close this and check the activity before you post it again.`
                : canComment
                  ? gt`You have an unsent comment. It is kept if you do not post it.`
                  : gt`You have an unsent comment. You cannot comment here, so it stays unsent.`}
            </p>
            <blockquote
              dir={textDirection(draftBody) ?? "auto"}
              className="line-clamp-4 border-s-2 ps-3 whitespace-pre-wrap wrap-anywhere"
            >
              {draftBody}
            </blockquote>
          </section>
        ) : null}
        {commented ? (
          <p role="status" className="text-sm">
            {gt`Your comment is posted. Trying again does not post it twice.`}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {running
            ? gt({ context: "button, closes the dialog" })`Close`
            : gt({ context: "button, leaves the proposal undecided" })`Cancel`}
        </Button>
        {hasDraft ? (
          <>
            <Button
              type="button"
              variant={canPost ? "outline" : decisionVariant}
              disabled={disabled}
              onClick={() => decide(false)}
            >
              {copy.withoutComment}
            </Button>
            {canPost ? (
              <Button
                type="button"
                variant={decisionVariant}
                disabled={disabled}
                onClick={() => decide(true)}
              >
                {copy.withComment}
              </Button>
            ) : null}
          </>
        ) : question.decision === "decline" ? (
          <Button type="submit" variant="destructive" disabled={disabled}>
            {copy.action}
          </Button>
        ) : (
          <DialogAction type="submit" disabled={disabled}>
            {copy.action}
          </DialogAction>
        )}
      </DialogFooter>
    </form>
  );
}
