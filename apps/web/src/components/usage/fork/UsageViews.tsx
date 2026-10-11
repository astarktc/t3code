/**
 * The Usage page's Group by (Harness / Model / Env) and 13 Mo pieces: state and shortcuts
 * (`useUsageViews`), header controls, the summary rows' view and a series' mark. Fork-owned.
 */
import { useAtomValue } from "@effect/atom-react";
import type { UsageSummaryInput } from "@t3tools/contracts/usage";
import { formatMonthLong, formatMonthShort, isMonthsWindow } from "@t3tools/shared/fork/usage";
import { formatCount } from "@t3tools/shared/usageFormat";
import { part, plural, useGT, useLocale, useMessages } from "gt-react";

import { shortcutLabelForCommand } from "../../../keybindings";
import { primaryServerKeybindingsAtom } from "../../../state/server";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Toggle, ToggleGroup } from "../../ui/toggle-group";
import type { resolveUsageShortcut } from "../usageShortcuts";
import {
  usageSeriesView,
  type UsageEnvironment,
  type UsageSeries,
  type UsageSeriesKey,
  type UsageSeriesView,
} from "./usageSeries";
import {
  GROUP_BY_OPTIONS,
  MONTHS_WINDOW_MONTHS,
  isUsageGroupBy,
  type UsageGroupBy,
} from "./usageViewOptions";

export interface UsageViews {
  readonly groupBy: UsageGroupBy;
  readonly selectGroupBy: (groupBy: UsageGroupBy) => void;
  /** Limits are always current, so they have no grouping. */
  readonly showingLimits: boolean;
  /** Every environment the page knows, selected or not, so Env series keep their colors. */
  readonly environments: readonly UsageEnvironment[];
  /**
   * Called from the page's own keydown listener, after its guards, with the command the key
   * resolved to. True when the command was a Group by shortcut and is handled.
   */
  readonly handleShortcut: (
    command: ReturnType<typeof resolveUsageShortcut>,
    event: KeyboardEvent,
  ) => boolean;
  /** The 13 Mo window's label ("Dec 25 to Dec 26"); undefined for every other window. */
  readonly windowLabel: (window: UsageSummaryInput) => string | undefined;
}

export function useUsageViews(
  preferences: { readonly groupBy?: UsageGroupBy },
  updatePreferences: (patch: { readonly groupBy: UsageGroupBy }) => void,
  showingLimits: boolean,
  environments: readonly UsageEnvironment[],
): UsageViews {
  const gt = useGT();
  const locale = useLocale();
  const selectGroupBy = (groupBy: UsageGroupBy) => updatePreferences({ groupBy });

  return {
    groupBy: preferences.groupBy ?? "harness",
    selectGroupBy,
    showingLimits,
    environments,
    handleShortcut: (command, event) => {
      const option = GROUP_BY_OPTIONS.find((candidate) => candidate.command === command);
      if (!option) return false;
      event.preventDefault();
      event.stopPropagation();
      if (!showingLimits) selectGroupBy(option.value);
      return true;
    },
    windowLabel: (window) =>
      isMonthsWindow(window, MONTHS_WINDOW_MONTHS)
        ? gt`${{ start: formatMonthShort(window.sinceDay.slice(0, 7), locale) }} to ${{ end: formatMonthShort(window.untilDay.slice(0, 7), locale) }}`
        : undefined,
  };
}

function useGroupByTitle() {
  const gt = useGT();
  const m = useMessages();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  return (option: (typeof GROUP_BY_OPTIONS)[number]) => {
    const shortcut = shortcutLabelForCommand(keybindings, option.command, {
      context: { usagePageOpen: true },
    });
    return shortcut ? gt`${{ label: m(option.label) }} (${{ shortcut }})` : m(option.label);
  };
}

/** The wide header's Group by, left of the period so dropping both never moves the metric tabs. */
export function UsageGroupByToggle({ views }: { readonly views: UsageViews }) {
  const gt = useGT();
  const m = useMessages();
  const title = useGroupByTitle();
  if (views.showingLimits) return null;
  return (
    <ToggleGroup
      aria-label={gt`Group usage by`}
      variant="segmented"
      value={[views.groupBy]}
      onValueChange={(next) => {
        const value = next[0];
        if (isUsageGroupBy(value)) views.selectGroupBy(value);
      }}
    >
      {GROUP_BY_OPTIONS.map((option) => (
        <Toggle key={option.value} value={option.value} title={title(option)}>
          {m(option.label)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

/** The compact header's Group by. */
export function UsageGroupBySelect({ views }: { readonly views: UsageViews }) {
  const gt = useGT();
  const m = useMessages();
  const title = useGroupByTitle();
  if (views.showingLimits) return null;
  return (
    <Select
      value={views.groupBy}
      onValueChange={(value) => {
        if (isUsageGroupBy(value)) views.selectGroupBy(value);
      }}
    >
      <SelectTrigger
        aria-label={gt`Group usage by`}
        size="compact"
        variant="ghost"
        className="w-auto min-w-0"
      >
        <SelectValue>
          {views.groupBy === "family"
            ? gt`By model`
            : views.groupBy === "environment"
              ? gt`By env`
              : gt`By harness`}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {GROUP_BY_OPTIONS.map((option) => (
          <SelectItem key={option.value} value={option.value} title={title(option)}>
            {m(option.label)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export interface UsageSeriesRows extends UsageSeriesView {
  /** "3 sessions", or "3 requests" for a model family. */
  readonly countLabel: (key: UsageSeriesKey) => string;
  /**
   * The 13 Mo period's copy, which the page shows in place of its own hour and day copy;
   * undefined in every other period.
   */
  readonly monthCopy: { readonly chartTitle: string; readonly timeLabel: string } | undefined;
  /** A Breakdown row's month, e.g. "December 2026". */
  readonly monthLabel: (month: string) => string;
}

export function useUsageSeriesView(
  views: UsageViews,
  input: Omit<Parameters<typeof usageSeriesView>[0], "groupBy" | "environments">,
): UsageSeriesRows {
  const gt = useGT();
  const locale = useLocale();
  const view = usageSeriesView({
    ...input,
    groupBy: views.groupBy,
    environments: views.environments,
  });
  return {
    ...view,
    monthCopy: view.monthly
      ? {
          chartTitle: input.metric === "tokens" ? gt`Monthly processed tokens` : gt`Monthly cost`,
          timeLabel: gt`Month`,
        }
      : undefined,
    monthLabel: (month) => formatMonthLong(month, locale),
    countLabel: (key) => {
      const count = view.totals(key)?.count ?? 0;
      const formatted = formatCount(count, locale);
      return views.groupBy === "family"
        ? gt`${plural(
            { count },
            { one: part`${{ formatted }} request`, other: part`${{ formatted }} requests` },
          )}`
        : gt`${plural(
            { count },
            { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` },
          )}`;
    },
  };
}

export function UsageSeriesMark({
  series,
  className,
}: {
  readonly series: UsageSeries;
  readonly className: string;
}) {
  return series.driverKind === undefined ? null : (
    <ProviderInstanceIcon
      driverKind={series.driverKind}
      displayName={series.label}
      iconClassName={className}
    />
  );
}
