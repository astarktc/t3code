import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  checkIssueCommentDoubt,
  dropIssueComment,
  issueCommentDoubtAtom,
  releaseIssueComment,
} from "@t3tools/client-runtime/fork/issueIntake";
import { issueCommentDraftAtom } from "@t3tools/client-runtime/state/issues";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueRef } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";
import { useContext, type ReactNode } from "react";

import { textDirection } from "~/textDirection";

import { ComposerSurface } from "../../chat/ComposerSurface";
import { Button } from "../../ui/button";
import { RefreshIcon } from "../../ui/refresh-icon";
import { readIssueAgain } from "./useIssueCommentPost";

/**
 * Stands in for the composer (`children`) while a comment may already be posted (QM-637): sending it
 * again takes a fresh read of the thread and the viewer saying it is not there. It sits below the
 * activity instead of floating over it like the composer: its height varies, and the viewer has to
 * read the newest comments beside it.
 */
export function IssueCommentGate({
  environmentId,
  reference,
  draftUrl,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly draftUrl: string;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const doubt = useAtomValue(issueCommentDoubtAtom(environmentId, draftUrl));
  const posting = useAtomValue(
    issueCommentDraftAtom(environmentId, draftUrl),
    (draft) => draft.posting,
  );
  if (doubt === null || posting) return children;
  const reading = doubt.thread === "reading";
  return (
    <div data-slot="issue-comment-gate" className="shrink-0 px-3 pt-1">
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <section
            aria-label={gt`Unconfirmed comment`}
            className="relative z-10 flex flex-col gap-2 p-3.5 text-sm"
          >
            <div role="alert">
              <p className="font-medium">{gt`This comment may already be posted`}</p>
              <p className="text-muted-foreground">
                {reading
                  ? gt`Reading the activity again…`
                  : doubt.thread === "read"
                    ? gt`It was not recognized in the activity above. Look for it there before you post it again.`
                    : gt`The activity could not be read again. Check again before you post it again.`}
              </p>
            </div>
            <blockquote
              dir={textDirection(doubt.body) ?? "auto"}
              className="max-h-32 overflow-y-auto border-s-2 ps-3 whitespace-pre-wrap wrap-anywhere"
            >
              {doubt.body}
            </blockquote>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="xs"
                variant="ghost"
                disabled={reading}
                aria-busy={reading}
                onClick={() =>
                  void checkIssueCommentDoubt(registry, {
                    environmentId,
                    draftUrl,
                    readThread: () => readIssueAgain(registry, environmentId, reference),
                  })
                }
              >
                <RefreshIcon size="sm" refreshing={reading} />
                {gt`Check again`}
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={doubt.thread !== "read"}
                onClick={() => releaseIssueComment(registry, environmentId, draftUrl)}
              >
                {gt`It was not posted`}
              </Button>
              <Button
                size="xs"
                variant="outline"
                onClick={() => dropIssueComment(registry, environmentId, draftUrl)}
              >
                {gt`It was posted`}
              </Button>
            </div>
          </section>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
      {/* The composer's own bottom inset. */}
      <div
        aria-hidden
        className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
      />
    </div>
  );
}
