import {
  intakeDuplicateTargets,
  type IssueDuplicateTarget,
} from "@t3tools/client-runtime/fork/issueIntake";
import {
  continueIssuePage,
  holdIssuePages,
  type HeldIssuePage,
} from "@t3tools/client-runtime/issue-list";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueDetail, IssueListInput, IssueRef } from "@t3tools/contracts/issue";
import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { issueEnvironment } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";

import { readableFailure } from "../../pullRequest/pullRequestDetail.logic";
import { PullRequestPeopleGhost } from "../../pullRequest/PullRequestGhosts";
import { Button } from "../../ui/button";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../../ui/combobox";
import { issueStatePresentation } from "../issuePresentation";

const QUERY_MAX_LENGTH = 200;

/** Searches the entry's own project, open and closed, for the issue it repeats. */
export function IssueDuplicatePicker({
  environmentId,
  reference,
  detail,
  target,
  disabled,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: IssueRef;
  readonly detail: IssueDetail;
  readonly target: IssueDuplicateTarget | null;
  readonly disabled: boolean;
  readonly onSelect: (target: IssueDuplicateTarget) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wanted = query.trim().slice(0, QUERY_MAX_LENGTH);
  const search = useDebouncedValue(wanted, 250);
  const input: IssueListInput = {
    state: "all",
    projectId: reference.projectId,
    host: detail.host,
    scopes: [detail.scope],
    limit: 30,
    ...(search === "" ? {} : { query: search }),
  };
  const list = useEnvironmentQuery(open ? issueEnvironment.list({ environmentId, input }) : null);
  const loadPage = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const [continued, setContinued] = useState<HeldIssuePage | null>(null);
  const [loading, setLoading] = useState<HeldIssuePage | null>(null);
  const latestLoad = useRef<HeldIssuePage | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const answer = search === wanted ? list.data : null;
  // Pages belong to the first page they carry on, so another search never shows them.
  const page =
    answer === null
      ? null
      : continued?.answer === answer
        ? continued
        : (holdIssuePages([[environmentId, answer]], new Map()).get(environmentId) ?? null);
  const loadingMore = page !== null && loading?.answer === page.answer;
  const hasMore = page !== null && Object.keys(page.nextCursors).length > 0;
  const entries = intakeDuplicateTargets(detail, page?.entries ?? []);
  const keys = entries.map((entry) => entry.key);
  const error = list.error ?? page?.moreFailure ?? page?.errors[0]?.message ?? null;
  const searching = search !== wanted || (answer === null && list.isPending);

  // A slice is read a few pages deep, so it can hold no match while later ones do.
  const loadMore = async () => {
    if (page === null || !hasMore || loadingMore) return;
    latestLoad.current = page;
    setLoading(page);
    const result = await loadPage({
      environmentId,
      input: { ...input, cursors: page.nextCursors },
    });
    if (latestLoad.current !== page) return;
    const next = continueIssuePage(
      page,
      result._tag === "Success"
        ? result.value
        : {
            failure: readableFailure(squashAtomCommandFailure(result), gt`The tracker refused it.`),
          },
    );
    // The last page takes the button away, and a popup that loses its focus closes.
    const button = loadMoreRef.current;
    if (
      Object.keys(next.nextCursors).length === 0 &&
      button !== null &&
      button.ownerDocument.activeElement === button
    ) {
      searchRef.current?.focus({ preventScroll: true });
    }
    setLoading(null);
    setContinued(next);
  };
  return (
    <Combobox
      items={keys}
      filteredItems={keys}
      filter={null}
      autoHighlight
      value={target?.key ?? null}
      onValueChange={(key) => {
        const entry = entries.find((candidate) => candidate.key === key);
        if (entry) onSelect(entry);
      }}
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(next) => {
        if (!next) setQuery("");
      }}
      disabled={disabled}
    >
      <ComboboxTrigger
        render={
          <Button
            type="button"
            variant="outline"
            className="w-full justify-between"
            aria-label={
              target === null
                ? gt`Choose the original issue`
                : gt`Original issue, ${{ key: target.displayKey }}: ${{ title: target.title }}`
            }
          />
        }
      >
        <span className="min-w-0 truncate" dir="auto">
          {target === null
            ? gt`Choose the original issue`
            : `${target.displayKey} · ${target.title}`}
        </span>
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
      </ComboboxTrigger>
      <ComboboxPopup align="start" side="bottom">
        <ComboboxSearchInput
          ref={searchRef}
          aria-label={gt`Search issues in ${{ project: detail.scope }}`}
          placeholder={gt`Search by title or key`}
          value={query}
          pending={searching}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxList scrollAreaClassName="max-h-72">
          {searching ? (
            <PullRequestPeopleGhost rows={4} />
          ) : entries.length === 0 ? (
            <p className="p-2 text-xs text-muted-foreground">
              {error !== null
                ? gt`The issues could not be read. ${{ error }}`
                : hasMore
                  ? gt`No match so far.`
                  : gt`No issue in this project matches.`}
            </p>
          ) : (
            entries.map((entry, index) => {
              const state = issueStatePresentation(entry.state);
              return (
                <ComboboxItem key={entry.key} index={index} value={entry.key}>
                  <state.Icon
                    role="img"
                    aria-label={state.label}
                    className={cn("size-3.5 shrink-0", state.toneClassName)}
                  />
                  <span className="shrink-0 text-muted-foreground">{entry.displayKey}</span>
                  <span className="min-w-0 flex-1 truncate" dir={textDirection(entry.title)}>
                    {entry.title}
                  </span>
                </ComboboxItem>
              );
            })
          )}
        </ComboboxList>
        {!searching && hasMore ? (
          <div className="flex shrink-0 flex-col gap-1.5 border-t p-2 text-xs text-muted-foreground">
            {error === null || entries.length === 0 ? null : (
              <p role="status">{gt`More issues could not be read. ${{ error }}`}</p>
            )}
            <Button
              ref={loadMoreRef}
              type="button"
              size="xs"
              variant="outline"
              // Stays focusable, so the popup keeps the focus while the page loads.
              aria-disabled={loadingMore}
              // A press leaves the focus in the search.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void loadMore()}
            >
              {loadingMore ? gt`Loading…` : page?.moreFailed ? gt`Retry` : gt`Load more`}
            </Button>
          </div>
        ) : null}
      </ComboboxPopup>
    </Combobox>
  );
}
