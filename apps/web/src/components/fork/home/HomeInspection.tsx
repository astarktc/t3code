import type { IssueParentResolution } from "@t3tools/client-runtime/fork/issueWorkPicture";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail, IssueDetailInput, IssueListEntry } from "@t3tools/contracts/issue";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { IssueIntakeNote } from "~/components/issue/fork/IssueIntakeNote";
import { T, useGT } from "gt-react";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { createMarkdownRenderer } from "~/components/chat/markdownRenderer";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { HomeFacts } from "./HomeFacts";
import { isQuartermaster, rateLimited } from "./homeIssues";

// Unlike the interactive issue panel, inspecting work must not open previews or fetch embeds.
const renderer = createMarkdownRenderer({
  markdown: { math: false, breaks: true, escapeHtml: true, insights: false, extensions: {} },
  urlTransform: () => "",
  components: {
    a: ({ children }) => <span>{children}</span>,
    img: ({ alt }) => <span>{alt}</span>,
    input: ({ checked }) => <input type="checkbox" checked={checked} disabled />,
  },
});

function HomeMarkdown({ text }: { text: string }) {
  return (
    <div className="chat-markdown min-w-0 overflow-x-auto">
      {renderer.element(renderer.parse(text))}
    </div>
  );
}

function matchesItem(detail: IssueDetail | null, item: IssueListEntry): detail is IssueDetail {
  return (
    detail !== null &&
    isQuartermaster(detail, item.projectId) &&
    detail.key === item.key &&
    detail.displayKey === item.key &&
    detail.intakeStatus === item.intakeStatus &&
    (!item.itemId || !detail.itemId || detail.itemId === item.itemId)
  );
}

export function HomeInspection({
  environmentId,
  item,
  parent,
  onClose,
}: {
  environmentId: EnvironmentId;
  item: IssueListEntry;
  parent: IssueParentResolution | undefined;
  onClose: () => void;
}) {
  const gt = useGT();
  const { projectId, tracker, host, scope, key } = item;
  const input: IssueDetailInput = { projectId, tracker, host, scope, key };
  const query = useEnvironmentQuery(issueEnvironment.detail({ environmentId, input }));
  const issue = query.isSuccess && matchesItem(query.data, item) ? query.data : null;
  const summary = issue ?? item;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <div className="flex flex-wrap gap-2 pr-6 text-xs text-muted-foreground">
            <span className="font-mono">{key}</span> ·{" "}
            {item.intakeStatus ? (
              <IssueIntakeNote detail={item} />
            ) : summary.unavailableFields?.includes("state") ? (
              gt`State unavailable`
            ) : (
              summary.state.name
            )}{" "}
            · {new Date(summary.updatedAt).toLocaleString()}
          </div>
          <DialogTitle>
            <span className="wrap-anywhere">{summary.title}</span>
          </DialogTitle>
          <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <HomeFacts item={summary} parent={parent} detail />
            {summary.labels.map((label) => (
              <span key={label.name} className="rounded bg-muted px-1.5 py-0.5 wrap-anywhere">
                {label.name}
              </span>
            ))}
          </div>
          {summary.assignees.length > 0 && (
            <div className="text-xs text-muted-foreground">
              <T>Assignees</T> · {summary.assignees.map((a) => a.name ?? a.login).join(", ")}
            </div>
          )}
        </DialogHeader>
        <DialogPanel>
          {issue ? (
            <div className="space-y-4 text-sm leading-relaxed wrap-anywhere select-text">
              {!item.intakeStatus && <Blockers environmentId={environmentId} item={item} />}
              <HomeMarkdown text={issue.body || gt`No description`} />
              <h3 className="border-t pt-4 font-medium">
                <T>Comments</T>
              </h3>
              {issue.commentsUnavailable ? (
                <p>
                  <T>Comments unavailable</T>
                </p>
              ) : (
                <>
                  {issue.commentsCursor && (
                    <p className="text-xs text-muted-foreground">
                      <T>Older comments not loaded.</T>
                    </p>
                  )}
                  {issue.comments.length === 0 && (
                    <p className="text-muted-foreground">
                      <T>No comments</T>
                    </p>
                  )}
                  {issue.comments.map((comment) => (
                    <article className="space-y-1" key={comment.id}>
                      <div className="text-xs text-muted-foreground">
                        {comment.author?.name ?? comment.author?.login ?? gt`Unknown`} ·{" "}
                        {new Date(comment.createdAt).toLocaleString()}
                      </div>
                      <HomeMarkdown text={comment.body} />
                    </article>
                  ))}
                </>
              )}
            </div>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {query.isPending
                ? gt`Loading…`
                : rateLimited(query.failure) || rateLimited(query.error)
                  ? gt`Plane rate limit reached. Try again later.`
                  : gt`Details unavailable`}
            </p>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

function Blockers({ environmentId, item }: { environmentId: EnvironmentId; item: IssueListEntry }) {
  const gt = useGT();
  const [requested, setRequested] = useState(false);
  const { projectId, tracker, host, scope, key } = item;
  const input: IssueDetailInput = { projectId, tracker, host, scope, key, blockers: true };
  const query = useEnvironmentQuery(
    requested ? issueEnvironment.detail({ environmentId, input }) : null,
  );
  if (!requested)
    return (
      <Button
        size="sm"
        variant="outline"
        onClick={() => setRequested(true)}
      >{gt`Check blockers`}</Button>
    );
  const blockers =
    query.isSuccess && matchesItem(query.data, item) ? query.data.blockers : undefined;
  if (!blockers)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {query.isPending
          ? gt`Loading…`
          : rateLimited(query.failure) || rateLimited(query.error)
            ? gt`Plane rate limit reached. Try again later.`
            : gt`Blockers unavailable`}
      </p>
    );
  return (
    <div className="grid gap-2 rounded-lg border p-3 text-xs">
      {[
        { title: gt`Blocked by`, items: blockers.blockedBy, empty: gt`No blockers` },
        { title: gt`Blocking`, items: blockers.blocking, empty: gt`Not blocking other issues` },
      ].map(({ title, items, empty }) => (
        <section key={title}>
          <h3 className="font-medium">{title}</h3>
          {items.length ? (
            items.map((relation) => (
              <p key={relation.itemId}>
                {[relation.key, relation.title, relation.stateGroup].filter(Boolean).join(" · ") ||
                  gt`Unknown issue`}
              </p>
            ))
          ) : (
            <p className="text-muted-foreground">{empty}</p>
          )}
        </section>
      ))}
    </div>
  );
}
