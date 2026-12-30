import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  closedIntake,
  closedIntakeUrl,
  dropIssueComment,
  issueCommentDoubtAtom,
  issueDraftUrl,
  issueIntakeProgressAtom,
  trackerHasIntake,
} from "@t3tools/client-runtime/fork/issueIntake";
import { issueCommentDraftAtom } from "@t3tools/client-runtime/state/issues";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { IssueDetail, IssueRef } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";
import { CircleSlashIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useContext, useId } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { issueEnvironment } from "~/state/issues";
import type { EnvironmentQueryView } from "~/state/query";
import { textDirection } from "~/textDirection";

import { PullRequestsUnavailableState } from "../../pullRequest/PullRequestsUnavailableState";
import { Button } from "../../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../../ui/empty";
import { Label } from "../../ui/label";
import { RefreshIcon } from "../../ui/refresh-icon";
import { Textarea } from "../../ui/textarea";
import { IssueGlyph, issueTrackerPresentation } from "../issuePresentation";
import { readIssueAgain } from "./useIssueCommentPost";

type IssueView =
  | {
      readonly kind: "decided";
      readonly closed: NonNullable<ReturnType<typeof closedIntake>>;
      readonly draftUrl: string;
    }
  /** The key stopped resolving with a comment unsent, as when the entry was closed in Plane. */
  | {
      readonly kind: "unreadable";
      readonly url: string;
      readonly error: string;
      readonly draftUrl: string;
    };

const isUnsent = (draft: { readonly body: string }) => draft.body.trim() !== "";

/** What stands in for an issue that no longer opens; null leaves the panel as it is. */
export function useClosedIntakeView(
  environmentId: EnvironmentId,
  reference: IssueRef,
  url: string | undefined,
  query: Pick<EnvironmentQueryView<IssueDetail>, "data" | "error" | "isPending">,
): IssueView | null {
  const progress = useAtomValue(issueIntakeProgressAtom(environmentId, reference));
  const closed = closedIntake(progress, query.data);
  const issueUrl = closed?.entry.url ?? url ?? "";
  const draftUrl = issueDraftUrl(reference, issueUrl);
  // Only whether there is one: the whole panel reads this, and must not render on each keystroke.
  const unsent = useAtomValue(issueCommentDraftAtom(environmentId, draftUrl), isUnsent);
  if (closed !== null) return { kind: "decided", closed, draftUrl };
  return trackerHasIntake(reference.tracker) &&
    query.data === null &&
    query.error !== null &&
    !query.isPending &&
    issueUrl !== "" &&
    unsent
    ? { kind: "unreadable", url: issueUrl, error: query.error, draftUrl }
    : null;
}

export function ClosedIntakeView({
  view,
  environmentId,
  reference,
  threadRef,
  onSelectIssue,
}: {
  readonly view: IssueView;
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly threadRef: ScopedThreadRef | null;
  readonly onSelectIssue: ((reference: IssueRef & { readonly url: string }) => void) | undefined;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const openLink = useOpenLink(threadRef);
  const detailAtom = issueEnvironment.detail({ environmentId, input: reference });
  const checking = useAtomValue(detailAtom, (result) => result.waiting);
  const provider = issueTrackerPresentation(reference.tracker).providerName;

  const readAgain = async () => {
    const result = await readIssueAgain(registry, environmentId, reference);
    // Still pending on a read made after the decision: it was put back, so it can be decided again.
    if (result._tag === "Success" && result.value.intakeStatus === "pending") {
      registry.set(issueIntakeProgressAtom(environmentId, reference), { phase: "idle" });
    }
  };

  const link = (url: string, label: string) => (
    <Button
      size="sm"
      variant="outline"
      render={<a href={url} target="_blank" rel="noopener noreferrer" />}
      onClick={(event) => {
        event.preventDefault();
        void openLink(url, { event }).catch(console.error);
      }}
    >
      <ExternalLinkIcon aria-hidden className="size-3.5" />
      {label}
    </Button>
  );

  const draft = (
    <UnsentIssueComment environmentId={environmentId} draftUrl={view.draftUrl} key="draft" />
  );
  if (view.kind === "unreadable") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-y-auto">
        <PullRequestsUnavailableState
          icon={<IssueGlyph.issue />}
          title={gt`Could not load this issue`}
          error={view.error}
          onRetry={() => void readAgain()}
          host={{ url: view.url, threadRef, openLabel: gt`Open on ${{ provider }}` }}
        />
        {draft}
      </div>
    );
  }

  const { choice, entry } = view.closed;
  const original = choice.decision === "duplicate" ? choice.target : null;
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto">
      <Empty>
        <EmptyMedia variant="icon">
          {original === null ? <CircleSlashIcon aria-hidden /> : <CopyIcon aria-hidden />}
        </EmptyMedia>
        <EmptyHeader role="status">
          <EmptyTitle>
            {original === null
              ? gt`${{ key: entry.displayKey }} was declined`
              : gt`${{ key: entry.displayKey }} is a duplicate of ${{ original: original.displayKey }}`}
          </EmptyTitle>
          <EmptyDescription>
            <bdi dir={textDirection(entry.title)}>{entry.title}</bdi>
            <br />
            {gt`It left Intake and is not a work item.`}
          </EmptyDescription>
        </EmptyHeader>
        <div className="flex flex-wrap justify-center gap-2">
          {original === null ? null : onSelectIssue === undefined ? (
            link(original.url, gt`Open ${{ issue: original.displayKey }}`)
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onSelectIssue({ ...reference, key: original.key, url: original.url })}
            >
              {gt`Open ${{ issue: original.displayKey }}`}
            </Button>
          )}
          {link(closedIntakeUrl(entry.url), gt`Open on ${{ provider }}`)}
          <Button
            size="sm"
            variant="outline"
            disabled={checking}
            aria-busy={checking}
            onClick={() => void readAgain()}
          >
            <RefreshIcon size="sm" refreshing={checking} />
            {gt`Check again`}
          </Button>
        </div>
      </Empty>
      {draft}
    </div>
  );
}

/** A comment left unsent on an issue with no composer any more: to copy, or to drop on purpose. */
function UnsentIssueComment({
  environmentId,
  draftUrl,
}: {
  readonly environmentId: EnvironmentId;
  readonly draftUrl: string;
}) {
  const gt = useGT();
  const id = useId();
  const registry = useContext(RegistryContext);
  const { body, posting } = useAtomValue(issueCommentDraftAtom(environmentId, draftUrl));
  const unconfirmed = useAtomValue(issueCommentDoubtAtom(environmentId, draftUrl)) !== null;
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  if (body.trim() === "") return null;
  return (
    <div className="flex shrink-0 flex-col gap-2 p-4">
      <Label htmlFor={id}>
        {unconfirmed ? gt`Your comment, which may already be posted` : gt`Your unsent comment`}
      </Label>
      <Textarea id={id} readOnly value={body} />
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={posting}
          onClick={() => dropIssueComment(registry, environmentId, draftUrl)}
        >
          {gt`Discard`}
        </Button>
        <Button size="sm" variant="outline" onClick={() => copyToClipboard(body)}>
          <CopyIcon aria-hidden className="size-3.5" />
          {isCopied ? gt`Copied` : gt({ context: "verb, copies the comment" })`Copy`}
        </Button>
      </div>
    </div>
  );
}
