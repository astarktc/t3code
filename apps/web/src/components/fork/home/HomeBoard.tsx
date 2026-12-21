import {
  resolveIssueParent,
  type IssueParentResolution,
} from "@t3tools/client-runtime/fork/issueWorkPicture";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueListEntry } from "@t3tools/contracts/issue";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  CornerDownRightIcon,
  BotIcon,
  ChevronRightIcon,
  CircleUserIcon,
  CompassIcon,
  LightbulbIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { HomeInspection } from "./HomeInspection";
import { HomeFacts } from "./HomeFacts";
import { homeTrees, type HomeSnapshot, type HomeTreeRow } from "./homeIssues";

const projectName = "Quartermaster";
const trackerName = "Plane";
const layoutNumbers = ["1", "2", "3", "4"];
const hasLabel = (item: IssueListEntry, name: string) =>
  item.labels.some((label) => label.name.toLowerCase() === name);
const ready = (item: IssueListEntry) => item.state.name.toLowerCase() === "ready for agent";
const parked = (item: IssueListEntry) =>
  item.stateGroup === "backlog" || item.state.name.toLowerCase() === "backlog";
const unknownState = (item: IssueListEntry) => item.unavailableFields?.includes("state");
const identity = (item: IssueListEntry) => item.itemId ?? item.key;
const updated = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

interface BoardProps {
  environmentId: EnvironmentId;
  snapshot: { work: HomeSnapshot | null; intake: HomeSnapshot | null; checkedAt: number | null };
  links: ReadonlyMap<string, readonly string[]>;
  onRefresh: () => void;
}

export function HomeBoard({ environmentId, snapshot, links, onRefresh }: BoardProps) {
  const gt = useGT();
  const [layout, setLayout] = useState("3");
  const [compact, setCompact] = useState(false);
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [review, setReview] = useState(false);
  const [inspected, setInspected] = useState<{ id: string; proposal: boolean } | null>(null);
  const { work, intake, checkedAt } = snapshot;
  const sorted = (work?.items ?? []).toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const partial = !work?.coverage.complete || sorted.some(unknownState);
  const labelsPartial =
    partial || sorted.some((item) => item.unavailableFields?.includes("labels"));
  const open = sorted.filter((item) => !unknownState(item) && item.state.category === "open");
  const selected = sorted.filter((item) => selection.includes(identity(item)));
  const inspectedItem = (inspected?.proposal ? intake?.items : sorted)?.find(
    (item) => identity(item) === inspected?.id,
  );
  const search = query.trim().toLowerCase();
  const matches = (item: IssueListEntry) =>
    [item.key, item.title, item.state.name, ...item.labels.map((label) => label.name)].some(
      (text) => text.toLowerCase().includes(search),
    );
  const matching = review ? selected : sorted.filter(matches);
  const proposals = intake?.items.filter(matches) ?? [];
  const lanes = [
    {
      title: gt`Needs you`,
      Icon: CircleUserIcon,
      tone: "text-warning",
      incomplete: labelsPartial,
      items: open.filter((item) => hasLabel(item, "needs alex")),
    },
    {
      title: gt`Ready for agent`,
      Icon: BotIcon,
      tone: "text-success",
      incomplete: partial,
      items: open.filter(ready),
    },
    {
      title: gt`Proposed for agent`,
      Icon: LightbulbIcon,
      tone: "text-info",
      incomplete: labelsPartial,
      items: open.filter((item) => !ready(item) && hasLabel(item, "proposed for agent")),
    },
  ];
  const groups = new Map<string, { rank: number; members: HomeTreeRow[] }>();
  for (const tree of work ? homeTrees(work, matching) : []) {
    const root = tree[0]!.item;
    const active = tree.filter(({ item }) => unknownState(item) || item.state.category === "open");
    const closed = active.length === 0;
    const backlog = !closed && active.every(({ item }) => !unknownState(item) && parked(item));
    const rank = closed ? 4 : backlog ? 3 : tree.length > 1 ? 0 : ready(root) ? 1 : 2;
    let title = root.state.name;
    if (review) title = gt`Selected`;
    else if (closed) {
      const cancelled = root.stateGroup === "cancelled" || root.state.closeReason === "cancelled";
      title = cancelled ? gt`Cancelled` : gt`Completed`;
    } else if (backlog) title = gt`Backlog`;
    else if (tree.length > 1) title = gt`Workstreams`;
    else if (unknownState(root)) title = gt`State unavailable`;
    else if (layout === "1") title = gt`Recently updated`;
    const group = groups.get(title) ?? { rank, members: [] };
    group.members.push(...tree);
    groups.set(title, group);
  }
  const rows = [...groups.entries()].sort((a, b) => a[1].rank - b[1].rank);
  const sectionStyle = cn(
    "divide-y",
    layout === "1" ? "border-y" : "overflow-hidden rounded-xl border bg-card",
    layout === "4" && "border-l-2 border-l-primary/60 bg-sidebar",
  );
  const renderItem = (item: IssueListEntry, rail: boolean, row?: HomeTreeRow) => (
    <HomeRow
      key={identity(item)}
      depth={row?.depth ?? 0}
      parent={row?.parent}
      item={item}
      rail={rail}
      compact={compact}
      layout={layout}
      statuses={links.get(item.key)}
      selected={selection.includes(identity(item))}
      onInspect={() =>
        setInspected({ id: identity(item), proposal: item.intakeStatus === "pending" })
      }
      onSelect={(checked) => {
        setSelection(
          checked
            ? [...selection, identity(item)]
            : selection.filter((key) => key !== identity(item)),
        );
        if (!checked && selection.length === 1) setReview(false);
      }}
    />
  );
  const loading = checkedAt === null;
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 @3xl:px-7">
        <div className="min-w-40 flex-1 @3xl:max-w-sm">
          <Input
            type="search"
            size="sm"
            aria-label={gt`Search`}
            placeholder={gt`Search by key, title, state or label`}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setReview(false);
            }}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 @3xl:ml-auto">
          {selection.length > 0 && (
            <>
              <Button size="sm" variant="secondary" onClick={() => setReview(!review)}>
                {review ? gt`Back` : gt`Review selection`} · {selection.length}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setSelection([]);
                  setReview(false);
                }}
              >
                <T>Clear</T>
              </Button>
            </>
          )}
          <ToggleGroup
            value={[layout]}
            aria-label={gt`Layout`}
            onValueChange={(values) => {
              if (values[0]) setLayout(values[0]);
            }}
          >
            {layoutNumbers.map((n) => (
              <Toggle key={n} value={n}>
                {n}
              </Toggle>
            ))}
          </ToggleGroup>
          <ToggleGroup
            aria-label={gt`Density`}
            value={[compact ? "compact" : "comfortable"]}
            onValueChange={(values) => {
              if (values[0]) setCompact(values[0] === "compact");
            }}
          >
            <Toggle value="compact">
              <T>Compact</T>
            </Toggle>
            <Toggle value="comfortable">
              <T>Comfortable</T>
            </Toggle>
          </ToggleGroup>
        </div>
      </div>
      <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[132rem] px-4 pt-4 pb-16 @3xl:px-7 @3xl:pt-6">
          <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="rounded-lg bg-primary/10 p-1.5 text-primary">
              <CompassIcon className="size-5" />
            </span>
            <h2 className="text-lg font-semibold tracking-tight">{projectName}</h2>
            {(!partial || open.length > 0) && (
              <span className="text-sm text-muted-foreground">
                {gt`${{ count: partial ? `${open.length}+` : open.length }} open`}
              </span>
            )}
            <div
              className="ml-auto flex items-center gap-2 text-xs text-muted-foreground"
              role="status"
            >
              {loading ? (
                gt`Loading…`
              ) : (
                <>
                  <span className={work?.coverage.complete ? undefined : "text-warning"}>
                    <ReadStatus result={work} />
                  </span>{" "}
                  · {new Date(checkedAt).toLocaleTimeString()}
                </>
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={gt`Refresh`}
                disabled={loading}
                onClick={onRefresh}
              >
                <RefreshCwIcon />
              </Button>
            </div>
          </div>
          {work && (work.items.length > 0 || work.coverage.complete) && (
            <div
              className={cn(
                "grid items-start gap-6 @5xl:gap-9",
                layout !== "2" &&
                  "@[52rem]:grid-cols-[minmax(0,1fr)_20rem] @[88rem]:grid-cols-[minmax(0,1fr)_41rem] @[119rem]:grid-cols-[minmax(0,1fr)_62rem]",
              )}
            >
              <section className="grid min-w-0 gap-5">
                {review && (
                  <p className="text-sm text-muted-foreground">
                    <T>Local selection only. Nothing is sent or approved.</T>
                  </p>
                )}
                {!review && (
                  <HomeGroup
                    title={gt`Pending Intake`}
                    initialOpen
                    count={
                      intake?.coverage.complete
                        ? proposals.length
                        : proposals.length
                          ? `${proposals.length}+`
                          : "?"
                    }
                  >
                    <div className={sectionStyle}>
                      {!intake?.coverage.complete && (
                        <p className="px-3 py-2 text-xs text-muted-foreground">
                          {loading ? gt`Loading…` : <ReadStatus result={intake} />}
                        </p>
                      )}
                      {intake?.coverage.complete && !proposals.length && (
                        <p className="px-3 py-2 text-xs text-muted-foreground">
                          {search ? gt`No matches` : gt`No proposals returned`}
                        </p>
                      )}
                      {proposals.map((item) => renderItem(item, false))}
                    </div>
                  </HomeGroup>
                )}
                {matching.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    {!work.coverage.complete
                      ? gt`Unknown`
                      : search || review
                        ? gt`No matching issues`
                        : gt`No issues`}
                  </p>
                )}
                {rows.map(([title, { rank, members }]) => (
                  <HomeGroup
                    key={`${review || !!search}:${title}`}
                    title={title}
                    initialOpen={review || !!search || rank < 3}
                    count={members.length}
                  >
                    <div className={sectionStyle}>
                      {members.map((row) => renderItem(row.item, false, row))}
                    </div>
                  </HomeGroup>
                ))}
              </section>
              <aside
                className={cn(
                  "grid min-w-0 gap-4",
                  layout === "2"
                    ? "order-first"
                    : "@[52rem]:sticky @[52rem]:top-5 @[52rem]:max-h-[calc(100dvh-12rem)] @[52rem]:overflow-y-auto",
                  "@max-[52rem]:order-first",
                )}
              >
                <div
                  className={cn(
                    "grid items-start gap-4",
                    layout === "2"
                      ? "@[52rem]:grid-cols-3"
                      : "@[88rem]:grid-cols-2 @[119rem]:grid-cols-3",
                  )}
                >
                  {lanes.map(({ title, Icon, tone, incomplete, items: candidates }) => (
                    <section key={title} className="min-w-0">
                      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                        <Icon className={cn("size-4", tone)} />
                        {title}
                        <span className="font-normal text-muted-foreground">
                          {incomplete
                            ? candidates.length
                              ? `${candidates.length}+`
                              : "?"
                            : candidates.length}
                        </span>
                      </h3>
                      <div
                        className={cn(
                          sectionStyle,
                          layout === "2"
                            ? "max-h-72 overflow-y-auto"
                            : "@max-[52rem]:max-h-52 @max-[52rem]:overflow-y-auto",
                        )}
                      >
                        {candidates.length ? (
                          candidates.map((item) => renderItem(item, true))
                        ) : (
                          <div className="p-3 text-xs text-muted-foreground">
                            {incomplete ? gt`Unknown` : gt`No matching issues`}
                          </div>
                        )}
                      </div>
                    </section>
                  ))}
                </div>
                <div className="space-y-1 text-xs leading-5 text-muted-foreground">
                  {sorted.some((item) => item.parent === undefined) && (
                    <p>
                      <T>Some parent relationships are unknown.</T>
                    </p>
                  )}
                  <p>
                    <T>Links show visible project threads, not assignments.</T>
                  </p>
                </div>
              </aside>
            </div>
          )}
        </div>
      </div>
      {inspectedItem && (
        <HomeInspection
          key={identity(inspectedItem)}
          item={inspectedItem}
          parent={
            work && !inspected?.proposal ? resolveIssueParent(inspectedItem, work) : undefined
          }
          environmentId={environmentId}
          onClose={() => setInspected(null)}
        />
      )}
    </div>
  );
}

function ReadStatus({ result }: { result: HomeSnapshot | null }) {
  const gt = useGT();
  switch (result?.status) {
    case "complete":
      return trackerName;
    case "partial":
      return gt`Partial results`;
    case "stalled":
      return gt`Partial results · pagination stalled`;
    case "error":
      return result.items.length ? gt`Partial results · Plane read failed` : gt`Plane read failed`;
    case "rate-limited":
      return (
        <>
          {result.items.length > 0 && <>{gt`Partial results`} · </>}
          {gt`Plane rate limit reached. Try again later.`}
        </>
      );
    case "missing":
      return gt`QM scope missing from Plane`;
    default:
      return gt`Intake unavailable`;
  }
}

function HomeGroup({
  title,
  initialOpen,
  count,
  children,
}: {
  title: string;
  initialOpen: boolean;
  count: number | string;
  children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(initialOpen);
  return (
    <section className="min-w-0">
      <button
        type="button"
        className="mb-2 flex w-full cursor-pointer items-center gap-2 text-left text-sm font-semibold hover:text-primary"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRightIcon className={cn("size-4 text-muted-foreground", expanded && "rotate-90")} />
        {title}
        <span className="font-normal text-muted-foreground">{count}</span>
      </button>
      {expanded && children}
    </section>
  );
}

function HomeRow({
  item,
  rail,
  compact,
  layout,
  selected,
  statuses,
  depth,
  parent,
  onInspect,
  onSelect,
}: {
  item: IssueListEntry;
  rail: boolean;
  compact: boolean;
  layout: string;
  selected: boolean;
  statuses: readonly string[] | undefined;
  depth: number;
  parent: IssueParentResolution | undefined;
  onInspect: () => void;
  onSelect: (checked: boolean) => void;
}) {
  const gt = useGT();
  const running = statuses?.filter((status) => status === "running").length ?? 0;
  return (
    <div
      className={cn("flex items-center gap-2 px-3 hover:bg-accent/60", selected && "bg-primary/10")}
    >
      {depth > 0 && (
        <CornerDownRightIcon
          style={{ marginLeft: Math.min(depth - 1, 4) * 12 }}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
      )}
      {!item.intakeStatus && (
        <Checkbox
          variant={layout === "4" ? "contrast" : "default"}
          checked={selected}
          onCheckedChange={onSelect}
          aria-label={gt`Select ${{ key: item.key }}`}
        />
      )}
      <button
        type="button"
        onClick={onInspect}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left",
          compact ? "py-1.5" : "py-3",
        )}
      >
        {!rail && (layout === "1" || layout === "2") && (
          <span className="hidden w-16 shrink-0 font-mono text-xs text-muted-foreground @3xl:block">
            {item.key}
          </span>
        )}
        <span className="grid min-w-0 flex-1 gap-1">
          <span
            className={cn(
              "text-sm leading-5 font-medium wrap-anywhere",
              compact && "truncate",
              rail && !compact && "line-clamp-3",
            )}
          >
            {item.title}
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span
              className={cn(
                "font-mono",
                !rail && (layout === "1" || layout === "2") && "@3xl:hidden",
              )}
            >
              {item.key}
            </span>
            <span>
              {item.intakeStatus
                ? gt`Read-only proposal`
                : unknownState(item)
                  ? gt`State unavailable`
                  : item.state.name}
            </span>
            {!rail && <HomeFacts item={item} parent={parent} />}
            {statuses && (
              <span className={cn("inline-flex items-center gap-1", running > 0 && "text-success")}>
                <ActivityIcon className="size-3" />
                {running
                  ? gt`${{ count: running }} running · linked`
                  : gt`${{ count: statuses.length }} linked`}
              </span>
            )}
            {!compact &&
              item.labels.map((label) => (
                <span key={label.name} className="rounded bg-muted px-1.5 py-0.5 wrap-anywhere">
                  {label.name}
                </span>
              ))}
          </span>
        </span>
        {!rail && !compact && (
          <time className="shrink-0 text-xs text-muted-foreground" dateTime={item.updatedAt}>
            <span className="sr-only">{gt`Last updated`} </span>
            {updated.format(new Date(item.updatedAt))}
          </time>
        )}
        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
      </button>
    </div>
  );
}
