/**
 * The series of the Usage page's grouping: one per summary row, chart band and Breakdown column.
 * Fork-owned; the page reads its provider-keyed surfaces through `usageSeriesView`.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  MODEL_FAMILY_LABEL,
  MODEL_FAMILY_ORDER,
  enumerateMonths,
  isMonthsWindow,
  monthlyTotals,
  usageGroupingsOf,
  type ModelFamily,
  type MonthlyTotals,
  type PeriodValue,
} from "@t3tools/shared/fork/usage";
import type { DailyTotals, HourlyTotals, MergedUsage } from "@t3tools/shared/usageMerge";

import { PROVIDER_ORDER, PROVIDER_PRESENTATION, rankProvidersByMetric } from "../usageProviders";
import type { UsageMetric } from "../usageShortcuts";
import { MONTHS_WINDOW_MONTHS, type UsageGroupBy } from "./usageViewOptions";

/** Families are a color only. Vendors behind a built-in harness reuse its color. */
const FAMILY_COLOR = {
  anthropic: PROVIDER_PRESENTATION.claude.color,
  openai: PROVIDER_PRESENTATION.codex.color,
  google: PROVIDER_PRESENTATION.antigravity.color,
  xai: PROVIDER_PRESENTATION.grok.color,
  cursor: PROVIDER_PRESENTATION.cursor.color,
  meta: "#0ea5e9",
  moonshot: "#ec4899",
  zai: "#a855f7",
  deepseek: "#6366f1",
  xiaomi: "#65a30d",
  alibaba: "#14b8a6",
  mistral: "#f59e0b",
  unknown: "color-mix(in oklab, var(--foreground) 35%, var(--background))",
} satisfies Record<ModelFamily, string>;

/** Environments take these in turn, in label order. */
const ENVIRONMENT_COLORS = [
  "#0ea5e9",
  "#f59e0b",
  "#a855f7",
  "#10b981",
  "#ec4899",
  "#6366f1",
  "#ef4444",
  "#65a30d",
] as const;

export type UsageSeriesKey = UsageProviderKind | ModelFamily | EnvironmentId;

/** An environment the Env grouping can show. */
export interface UsageEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** One summary row, chart band and table column of the current grouping. */
export interface UsageSeries {
  readonly key: UsageSeriesKey;
  readonly label: string;
  readonly color: string;
  /** Harnesses show their mark; families and environments have none. */
  readonly driverKind?: ProviderDriverKind;
}

const HARNESS_SERIES: readonly UsageSeries[] = PROVIDER_ORDER.map((provider) => ({
  key: provider,
  ...PROVIDER_PRESENTATION[provider],
}));

const FAMILY_SERIES: readonly UsageSeries[] = MODEL_FAMILY_ORDER.map((family) => ({
  key: family,
  label: MODEL_FAMILY_LABEL[family],
  color: FAMILY_COLOR[family],
}));

/**
 * Every series of a grouping, in its stable reading order. Environments are known only at run
 * time: pass every environment the page knows, selected or not, so each keeps its color while
 * the selection changes.
 */
function seriesFor(
  groupBy: UsageGroupBy,
  environments: readonly UsageEnvironment[] = [],
): readonly UsageSeries[] {
  if (groupBy === "family") return FAMILY_SERIES;
  if (groupBy === "harness") return HARNESS_SERIES;
  const unique = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  return [...unique.values()]
    .toSorted(
      (left, right) =>
        left.label.localeCompare(right.label) ||
        left.environmentId.localeCompare(right.environmentId),
    )
    .map(({ environmentId, label }, index) => ({
      key: environmentId,
      label,
      color: ENVIRONMENT_COLORS[index % ENVIRONMENT_COLORS.length]!,
    }));
}

/** Series ranked by the selected metric, largest first; ties keep the reading order. */
function rankSeriesByMetric(
  series: readonly UsageSeries[],
  totals: (key: UsageSeriesKey) => PeriodValue | undefined,
  metric: UsageMetric,
): readonly UsageSeries[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = ({ key }: UsageSeries) => totals(key)?.[field] ?? 0;
  return series.toSorted((left, right) => value(right) - value(left));
}

export type UsagePeriod = DailyTotals | HourlyTotals | MonthlyTotals;

export interface UsageSeriesTotals extends PeriodValue {
  readonly costShare: number;
  readonly tokenShare: number;
  /** Sessions, except for model families, which count requests: a session can span several. */
  readonly count: number;
}

export interface UsageSeriesView {
  readonly groupBy: UsageGroupBy;
  /** The window shown is the 13 Mo period: one bar and one Breakdown row per month. */
  readonly monthly: boolean;
  /** The 13 Mo period's `YYYY-MM` months; empty in every other period. */
  readonly months: readonly string[];
  readonly monthlyTotals: readonly MonthlyTotals[];
  /** The series with usage or still loading, in reading order (chart and Breakdown). */
  readonly series: readonly UsageSeries[];
  /** `series` ranked by the selected metric (summary rows). */
  readonly ranked: readonly UsageSeries[];
  /** The chart's band order: fixed for harnesses and families, the shown series for Env. */
  readonly bandOrder: readonly UsageSeries[];
  readonly loadingKeys: ReadonlySet<UsageSeriesKey>;
  /** The Breakdown time table's periods, oldest first: hours, days or months. */
  readonly periods: readonly UsagePeriod[];
  readonly totals: (key: UsageSeriesKey) => UsageSeriesTotals | undefined;
  readonly isLoading: (key: UsageSeriesKey) => boolean;
  /** Loading and nothing to show yet, so the row shows a placeholder. */
  readonly awaitingData: (key: UsageSeriesKey) => boolean;
  readonly valueOf: (period: UsagePeriod | undefined, key: UsageSeriesKey) => PeriodValue;
  /** The period's hour start, `YYYY-MM` month or day. */
  readonly periodKey: (period: UsagePeriod) => string;
}

const NO_VALUE: PeriodValue = { costUsd: 0, totalTokens: 0 };

export function usageSeriesView({
  groupBy,
  environments,
  merged,
  shownWindow,
  activeProviders,
  loadingProviders,
  loadingPartial,
  metric,
}: {
  readonly groupBy: UsageGroupBy;
  /** Every environment the page knows, selected or not, so Env series keep their colors. */
  readonly environments: readonly UsageEnvironment[];
  readonly merged: MergedUsage;
  readonly shownWindow: UsageSummaryInput;
  /** Upstream's harness rows: providers with usage or still loading. */
  readonly activeProviders: readonly UsageProviderKind[];
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  readonly loadingPartial: boolean;
  readonly metric: UsageMetric;
}): UsageSeriesView {
  const groupings = usageGroupingsOf(merged);
  const byFamily = groupBy === "family";
  const byEnvironment = groupBy === "environment";
  const monthly = isMonthsWindow(shownWindow, MONTHS_WINDOW_MONTHS);

  const totals = (key: UsageSeriesKey): UsageSeriesTotals | undefined => {
    if (byFamily) {
      const family = groupings.families.find((entry) => entry.family === key);
      return family && { ...family, count: family.records };
    }
    const entry = byEnvironment
      ? groupings.environments.find((environment) => environment.environmentId === key)
      : merged.providers.find((provider) => provider.provider === key);
    return entry && { ...entry, count: entry.sessions };
  };
  // Any provider still loading may add to every model family and every environment.
  const loadingProviderKeys: ReadonlySet<UsageSeriesKey> = loadingProviders;
  const isLoading = (key: UsageSeriesKey) =>
    byFamily || byEnvironment ? loadingPartial : loadingProviderKeys.has(key);
  const activeKeys = new Set<UsageSeriesKey>(
    byFamily
      ? groupings.families
          // Family rows count requests, so a request-only family keeps its row.
          .filter((family) => family.records > 0 || family.totalTokens > 0 || family.costUsd > 0)
          .map((family) => family.family)
      : byEnvironment
        ? groupings.environments
            .filter(
              (environment) =>
                environment.records > 0 ||
                environment.sessions > 0 ||
                environment.totalTokens > 0 ||
                environment.costUsd > 0,
            )
            .map((environment) => environment.environmentId)
        : activeProviders,
  );
  const series = seriesFor(groupBy, [...groupings.environments, ...environments]).filter(
    ({ key }) => activeKeys.has(key),
  );
  // The summary rows rank by the selected metric in every grouping; harnesses through
  // upstream's own ranking.
  const ranked =
    byFamily || byEnvironment
      ? rankSeriesByMetric(series, totals, metric)
      : rankProvidersByMetric(activeProviders, merged.providers, metric).flatMap((provider) =>
          series.filter(({ key }) => key === provider),
        );

  const valueOf = (period: UsagePeriod | undefined, key: UsageSeriesKey): PeriodValue => {
    if (period === undefined) return NO_VALUE;
    const grouped =
      "month" in period
        ? period
        : "hourStart" in period
          ? groupings.hourly.get(period.hourStart)
          : groupings.daily.get(period.day);
    const values: ReadonlyMap<UsageSeriesKey, PeriodValue> | undefined = byFamily
      ? grouped?.byFamily
      : byEnvironment
        ? grouped?.byEnvironment
        : period.byProvider;
    return values?.get(key) ?? NO_VALUE;
  };

  const months = monthly ? enumerateMonths(shownWindow.sinceDay, shownWindow.untilDay) : [];
  const monthlyTotalsShown = monthly ? monthlyTotals(merged.daily, groupings) : [];
  return {
    groupBy,
    monthly,
    months,
    monthlyTotals: monthlyTotalsShown,
    series,
    ranked,
    bandOrder: byEnvironment ? series : seriesFor(groupBy),
    loadingKeys: new Set(series.filter(({ key }) => isLoading(key)).map(({ key }) => key)),
    periods:
      shownWindow.resolution === "hour"
        ? merged.hourly
        : monthly
          ? monthlyTotalsShown
          : merged.daily,
    totals,
    isLoading,
    awaitingData: (key) => {
      const entry = totals(key);
      return (
        isLoading(key) && (entry === undefined || (entry.totalTokens <= 0 && entry.costUsd <= 0))
      );
    },
    valueOf,
    periodKey: (period) =>
      "hourStart" in period ? period.hourStart : "month" in period ? period.month : period.day,
  };
}
