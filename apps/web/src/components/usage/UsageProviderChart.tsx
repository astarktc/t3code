import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import type { DailyTotals, HourlyTotals, MonthlyTotals } from "@t3tools/shared/usageMerge";
import {
  formatDayShort,
  formatHourShort,
  formatMonthLong,
  formatMonthShort,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { cn } from "~/lib/utils";
import {
  periodSeriesTotals,
  seriesFor,
  type UsageGroupBy,
  type UsageSeries,
  type UsageSeriesKey,
} from "./usageProviders";
import { observeResize } from "~/lib/observeResize";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;
const NONE_LOADING: ReadonlySet<UsageSeriesKey> = new Set();
const NO_MONTHS: readonly string[] = [];
const NO_MONTHLY: readonly MonthlyTotals[] = [];
/** A month's bar fills this share of its slot. */
const BAR_FILL = 0.6;

type UsagePeriodTotals = DailyTotals | HourlyTotals | MonthlyTotals;

export type UsageChartMetric = "tokens" | "cost";

interface UsageProviderChartProps {
  readonly series: readonly UsageSeries[];
  readonly groupBy?: UsageGroupBy;
  readonly loadingSeries?: ReadonlySet<UsageSeriesKey>;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly hours: readonly string[];
  readonly hourly: readonly HourlyTotals[];
  /** `YYYY-MM` months and their totals; read only at month resolution. */
  readonly months?: readonly string[];
  readonly monthly?: readonly MonthlyTotals[];
  readonly metric: UsageChartMetric;
  readonly referenceTime: string | undefined;
  /** Days and hours plot as lines; months as one stacked bar each. */
  readonly resolution: "day" | "hour" | "month";
  readonly timeZone: string;
  readonly hour12: boolean;
}

export interface DayColumn {
  readonly bands: readonly {
    readonly key: UsageSeriesKey;
    readonly value: number;
  }[];
  readonly total: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

function valueFor(
  totals: UsagePeriodTotals | undefined,
  key: UsageSeriesKey,
  metric: UsageChartMetric,
  groupBy: UsageGroupBy,
): number {
  const entry = periodSeriesTotals(totals, groupBy)?.get(key);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
}

/**
 * The band order of a grouping. Harnesses and families have a fixed one; environments are known
 * only at run time, so theirs is the order of the series shown.
 */
function bandOrder(groupBy: UsageGroupBy, series: readonly UsageSeries[]) {
  return groupBy === "environment" ? series : seriesFor(groupBy);
}

export function buildPeriodColumns(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, UsagePeriodTotals>,
  metric: UsageChartMetric,
  groupBy: UsageGroupBy = "harness",
  series: readonly UsageSeries[] = [],
): readonly DayColumn[] {
  return periods.map((period) => {
    const entry = byPeriod.get(period);
    const bands = bandOrder(groupBy, series).map(({ key }) => ({
      key,
      value: valueFor(entry, key, metric, groupBy),
    }));
    return { bands, total: bands.reduce((sum, band) => sum + band.value, 0) };
  });
}

function monotoneTangents(points: readonly Point[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }

  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }

  return tangents;
}

interface CurveSegment {
  readonly from: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly to: Point;
}

function smoothCurve(points: readonly Point[]): readonly CurveSegment[] {
  if (points.length < 2) return [];
  const tangents = monotoneTangents(points);
  const segments: CurveSegment[] = [];

  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    segments.push({
      from,
      c1: { x: from.x + dx / 3, y: from.y + ((tangents[index] ?? 0) * dx) / 3 },
      c2: { x: to.x - dx / 3, y: to.y - ((tangents[index + 1] ?? 0) * dx) / 3 },
      to,
    });
  }
  return segments;
}

function curvePath(segments: readonly CurveSegment[]): string {
  const first = segments[0];
  if (first === undefined) return "";
  let path = `M${first.from.x.toFixed(2)},${first.from.y.toFixed(2)}`;
  for (const segment of segments) {
    path += ` C${segment.c1.x.toFixed(2)},${segment.c1.y.toFixed(2)} ${segment.c2.x.toFixed(2)},${segment.c2.y.toFixed(2)} ${segment.to.x.toFixed(2)},${segment.to.y.toFixed(2)}`;
  }
  return path;
}

function areaPath(line: string) {
  return line === "" ? "" : `${line} L${VIEW_WIDTH},${VIEW_HEIGHT} L0,${VIEW_HEIGHT} Z`;
}

function niceScale(
  peak: number,
  count: number,
  minStep: number,
): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };

  const rawStep = peak / count;
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const normalized = rawStep / magnitude;
  const step = Math.max(
    (normalized > 5 ? 10 : normalized > 2 ? 5 : normalized > 1 ? 2 : 1) * magnitude,
    minStep,
  );

  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

const PLACEHOLDER_TICKS = Array.from({ length: TICK_COUNT + 1 }, (_, index) => index);

function chartScale(
  columns: readonly DayColumn[],
  loadingSeries: ReadonlySet<UsageSeriesKey>,
  minStep: number,
  stacked = false,
) {
  // Layered series each start at zero; summing peaks would waste plot height. Stacked bars
  // reach their column's total.
  const peak = columns.reduce(
    (max, column) =>
      stacked
        ? Math.max(max, column.total)
        : column.bands.reduce((inner, band) => Math.max(inner, band.value), max),
    0,
  );
  return peak === 0 && loadingSeries.size > 0
    ? { max: TICK_COUNT, ticks: PLACEHOLDER_TICKS, labeled: false }
    : { ...niceScale(peak, TICK_COUNT, minStep), labeled: true };
}

function valueToY(value: number, max: number) {
  return max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);
}

export function buildChart(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, UsagePeriodTotals>,
  metric: UsageChartMetric,
  groupBy: UsageGroupBy,
  series: readonly UsageSeries[],
  loadingSeries: ReadonlySet<UsageSeriesKey>,
) {
  const columns = buildPeriodColumns(periods, byPeriod, metric, groupBy, series);
  // Labels show whole tokens or whole cents, so finer steps would repeat a label.
  const scale = chartScale(columns, loadingSeries, metric === "tokens" ? 1 : 0.01);
  const stepX = periods.length < 2 ? 0 : VIEW_WIDTH / (periods.length - 1);
  const order = bandOrder(groupBy, series).map(({ key }) => key);
  const paths = series.map(({ key, color }) => {
    const slot = order.indexOf(key);
    const line = curvePath(
      smoothCurve(
        columns.map((column, periodIndex) => ({
          x: periodIndex * stepX,
          y: valueToY(column.bands[slot]?.value ?? 0, scale.max),
        })),
      ),
    );
    return {
      key,
      color,
      loading: loadingSeries.has(key),
      total: columns.reduce((sum, column) => sum + (column.bands[slot]?.value ?? 0), 0),
      line,
      area: areaPath(line),
    };
  });

  return { columns, scale, stepX, paths: paths.toSorted((a, b) => b.total - a.total) };
}

/**
 * One bar per period, its segments stacked from the bottom in the series' reading order. Every
 * period keeps its slot, so a period without usage is an empty slot rather than a gap closed up.
 */
export function buildStackedChart(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, UsagePeriodTotals>,
  metric: UsageChartMetric,
  groupBy: UsageGroupBy,
  series: readonly UsageSeries[],
  loadingSeries: ReadonlySet<UsageSeriesKey>,
) {
  const shown = new Set(series.map(({ key }) => key));
  const columns = buildPeriodColumns(periods, byPeriod, metric, groupBy, series).map((column) => {
    // A bar stacks only the series it shows, so its height and total agree with the tooltip.
    const bands = column.bands.filter(({ key }) => shown.has(key));
    return { bands, total: bands.reduce((sum, band) => sum + band.value, 0) };
  });
  const scale = chartScale(columns, loadingSeries, metric === "tokens" ? 1 : 0.01, true);
  const slotWidth = periods.length === 0 ? 0 : VIEW_WIDTH / periods.length;
  const barWidth = slotWidth * BAR_FILL;
  const segments = columns.flatMap((column, periodIndex) => {
    let base = 0;
    return series.flatMap(({ key, color }) => {
      const value = column.bands.find((band) => band.key === key)?.value ?? 0;
      if (value <= 0) return [];
      const top = valueToY(base + value, scale.max);
      const bottom = valueToY(base, scale.max);
      base += value;
      return [
        {
          key,
          period: periods[periodIndex] ?? "",
          color,
          loading: loadingSeries.has(key),
          x: periodIndex * slotWidth + (slotWidth - barWidth) / 2,
          y: top,
          width: barWidth,
          height: bottom - top,
        },
      ];
    });
  });
  return { columns, scale, slotWidth, segments };
}

function UsageChartTooltip({
  tooltipRef,
  label,
  column,
  series,
  loadingSeries,
  format,
}: {
  readonly tooltipRef: React.Ref<HTMLDivElement>;
  readonly label: string;
  readonly column: DayColumn | undefined;
  readonly series: readonly UsageSeries[];
  readonly loadingSeries: ReadonlySet<UsageSeriesKey>;
  readonly format: (value: number) => string;
}) {
  const partial = series.some(({ key }) => loadingSeries.has(key));
  return (
    <div
      ref={tooltipRef}
      className="surface-glass pointer-events-none absolute z-10 min-w-36 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="mb-1 text-muted-foreground">{label}</div>
      {series.map(({ key, label: seriesLabel, color, driverKind }) => {
        return (
          <div key={key} className="flex items-center justify-between gap-3">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              {driverKind === undefined ? (
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: color }}
                />
              ) : (
                <ProviderInstanceIcon
                  driverKind={driverKind}
                  displayName={seriesLabel}
                  iconClassName="size-3"
                />
              )}
              {seriesLabel}
            </span>
            <span
              className={cn(
                "tabular-nums",
                loadingSeries.has(key) ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {format(column?.bands.find((band) => band.key === key)?.value ?? 0)}
            </span>
          </div>
        );
      })}
      <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
        <span className="text-muted-foreground">
          <T>Total</T>
        </span>
        <span className={cn("tabular-nums", partial ? "text-muted-foreground" : "text-foreground")}>
          {format(column?.total ?? 0)}
        </span>
      </div>
    </div>
  );
}

function UsageChartPlot({
  periods,
  columns,
  stepX,
  slotWidth,
  series,
  loadingSeries,
  format,
  formatTooltipPeriod,
  children,
}: {
  readonly periods: readonly string[];
  readonly columns: readonly DayColumn[];
  readonly stepX: number;
  /** Bars: each period owns an equal slot, hovered whole. Lines: periods are points. */
  readonly slotWidth?: number;
  readonly series: readonly UsageSeries[];
  readonly loadingSeries: ReadonlySet<UsageSeriesKey>;
  readonly format: (value: number) => string;
  readonly formatTooltipPeriod: (period: string) => string;
  readonly children: React.ReactNode;
}) {
  // The pointer's x as a fraction of the plot, so a period change re-derives the hovered bucket.
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);
  const hoverIndex =
    hoverFraction === null || periods.length === 0
      ? null
      : Math.min(
          periods.length - 1,
          slotWidth === undefined
            ? Math.round(hoverFraction * (periods.length - 1))
            : Math.floor(hoverFraction * periods.length),
        );

  const positionTooltip = () => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the hover tooltip through plot CSS variables before paint and on ResizeObserver
  useLayoutEffect(() => {
    if (hoverIndex === null) return;
    positionTooltip();

    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (plot === null || tooltip === null) return;

    return observeResize([plot, tooltip], positionTooltip);
  }, [hoverIndex, positionTooltip]);

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (plot === null || periods.length === 0) return;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return;
    const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    hoverPositionRef.current = { x: localX, y: localY };
    positionTooltip();
    setHoverFraction(localX / bounds.width);
  };

  const hoveredPeriod = hoverIndex === null ? undefined : periods[hoverIndex];

  return (
    <div
      ref={plotRef}
      className="relative h-56 flex-1"
      onMouseMove={handleMove}
      onMouseLeave={() => {
        hoverPositionRef.current = null;
        setHoverFraction(null);
      }}
    >
      <svg
        className="h-full w-full"
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        aria-hidden
      >
        {hoverIndex === null || slotWidth === undefined ? null : (
          <rect
            x={hoverIndex * slotWidth}
            y={PLOT_TOP}
            width={slotWidth}
            height={VIEW_HEIGHT - PLOT_TOP}
            fill="currentColor"
            fillOpacity={0.08}
            className="text-muted-foreground"
          />
        )}
        {children}
        {hoverIndex === null || slotWidth !== undefined ? null : (
          <line
            x1={hoverIndex * stepX}
            x2={hoverIndex * stepX}
            y1={PLOT_TOP}
            y2={VIEW_HEIGHT}
            stroke="currentColor"
            strokeWidth={1}
            className="text-muted-foreground"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {hoverIndex === null || hoveredPeriod === undefined ? null : (
        <UsageChartTooltip
          tooltipRef={tooltipRef}
          label={formatTooltipPeriod(hoveredPeriod)}
          column={columns[hoverIndex]}
          series={series}
          loadingSeries={loadingSeries}
          format={format}
        />
      )}
    </div>
  );
}

export function UsageProviderChart({
  series,
  groupBy = "harness",
  loadingSeries = NONE_LOADING,
  days,
  daily,
  hours,
  hourly,
  months = NO_MONTHS,
  monthly = NO_MONTHLY,
  metric,
  referenceTime,
  resolution,
  timeZone,
  hour12,
}: UsageProviderChartProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const periods = resolution === "hour" ? hours : resolution === "month" ? months : days;
  const totals: readonly UsagePeriodTotals[] =
    resolution === "hour" ? hourly : resolution === "month" ? monthly : daily;
  const byPeriod = new Map(
    totals.map((entry) => [
      "hourStart" in entry ? entry.hourStart : "month" in entry ? entry.month : entry.day,
      entry,
    ]),
  );
  const chart =
    resolution === "month"
      ? {
          kind: "bars" as const,
          ...buildStackedChart(periods, byPeriod, metric, groupBy, series, loadingSeries),
        }
      : {
          kind: "lines" as const,
          ...buildChart(periods, byPeriod, metric, groupBy, series, loadingSeries),
        };
  const { columns, scale } = chart;

  const toY = (value: number) => valueToY(value, scale.max);
  const seriesClassName = (loading: boolean) =>
    cn("transition-opacity", loading && "opacity-40 delay-150");
  const format = metric === "tokens" ? formatTokens : (value: number) => formatUsd(value, locale);
  const formatPeriod = (period: string) =>
    resolution === "hour"
      ? formatHourShort(period, timeZone, hour12, locale)
      : resolution === "month"
        ? formatMonthShort(period, locale)
        : formatDayShort(period, locale);
  const formatTooltipPeriod = (period: string) =>
    resolution === "hour" && referenceTime !== undefined
      ? formatRelativeHourShort(period, referenceTime, timeZone, hour12, m, locale)
      : resolution === "month"
        ? formatMonthLong(period, locale)
        : formatPeriod(period);
  const groupCaption = {
    harness: {
      hour: { tokens: gt`Hourly processed tokens by provider`, cost: gt`Hourly cost by provider` },
      day: { tokens: gt`Daily processed tokens by provider`, cost: gt`Daily cost by provider` },
      month: {
        tokens: gt`Monthly processed tokens by provider`,
        cost: gt`Monthly cost by provider`,
      },
    },
    family: {
      hour: { tokens: gt`Hourly processed tokens by model`, cost: gt`Hourly cost by model` },
      day: { tokens: gt`Daily processed tokens by model`, cost: gt`Daily cost by model` },
      month: { tokens: gt`Monthly processed tokens by model`, cost: gt`Monthly cost by model` },
    },
    environment: {
      hour: {
        tokens: gt`Hourly processed tokens by environment`,
        cost: gt`Hourly cost by environment`,
      },
      day: {
        tokens: gt`Daily processed tokens by environment`,
        cost: gt`Daily cost by environment`,
      },
      month: {
        tokens: gt`Monthly processed tokens by environment`,
        cost: gt`Monthly cost by environment`,
      },
    },
  } as const;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <div aria-hidden className="relative h-56 w-14 shrink-0">
          {scale.labeled
            ? scale.ticks.map((tick) => (
                <span
                  key={tick}
                  className="absolute right-0 -translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
                  style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
                >
                  {tick === 0 ? "0" : format(tick)}
                </span>
              ))
            : null}
        </div>

        <UsageChartPlot
          periods={periods}
          columns={columns}
          stepX={chart.kind === "lines" ? chart.stepX : 0}
          {...(chart.kind === "bars" ? { slotWidth: chart.slotWidth } : {})}
          series={series}
          loadingSeries={loadingSeries}
          format={format}
          formatTooltipPeriod={formatTooltipPeriod}
        >
          {scale.ticks.map((tick) => {
            const y = toY(tick);
            return (
              <line
                key={tick}
                x1={0}
                x2={VIEW_WIDTH}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeWidth={1}
                className="text-border"
                vectorEffect="non-scaling-stroke"
              />
            );
          })}

          {chart.kind === "bars"
            ? chart.segments.map(({ key, period, color, loading, x, y, width, height }) => (
                <rect
                  key={`${period}:${key}`}
                  data-usage-bar={period}
                  data-usage-series={key}
                  x={x}
                  y={y}
                  width={width}
                  height={height}
                  className={seriesClassName(loading)}
                  fill={color}
                />
              ))
            : null}
          {chart.kind === "lines"
            ? chart.paths.map(({ key, color, loading, area }) => (
                <path
                  key={key}
                  d={area}
                  className={seriesClassName(loading)}
                  fill={color}
                  fillOpacity={0.12}
                />
              ))
            : null}
          {chart.kind === "lines"
            ? chart.paths.map(({ key, color, loading, line }) => (
                <path
                  key={key}
                  d={line}
                  className={seriesClassName(loading)}
                  fill="none"
                  stroke={color}
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                />
              ))
            : null}
        </UsageChartPlot>
      </div>

      {chart.kind === "bars" ? (
        // Every month is labelled under its own slot.
        <div aria-hidden className="flex pl-16 text-3xs text-muted-foreground uppercase">
          {periods.map((period) => (
            <span key={period} className="min-w-0 flex-1 truncate text-center">
              {formatPeriod(period)}
            </span>
          ))}
        </div>
      ) : (
        <div
          aria-hidden
          className="flex justify-between pl-16 text-3xs text-muted-foreground uppercase"
        >
          <span>{periods[0] === undefined ? "" : formatPeriod(periods[0])}</span>
          <span>
            {periods[Math.floor(periods.length / 2)] === undefined
              ? ""
              : formatPeriod(periods[Math.floor(periods.length / 2)] ?? "")}
          </span>
          <span>
            {periods[periods.length - 1] === undefined
              ? ""
              : formatPeriod(periods[periods.length - 1] ?? "")}
          </span>
        </div>
      )}

      {/* The plot and its axes are hover-only; this carries the same figures for screen readers.
          sr-only sits on a wrapper: Firefox does not clip a table's caption by the table's own box. */}
      <div className="sr-only">
        <table>
          <caption>{groupCaption[groupBy][resolution][metric]}</caption>
          <thead>
            <tr>
              <th scope="col">
                {resolution === "hour" ? gt`Hour` : resolution === "month" ? gt`Month` : gt`Day`}
              </th>
              {series.map(({ key, label: seriesLabel }) => (
                <th key={key} scope="col">
                  {seriesLabel}
                </th>
              ))}
              {series.length > 1 ? (
                <th scope="col">
                  <T>Total</T>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {periods.map((period, index) => {
              const column = columns[index];
              return (
                <tr key={period}>
                  <th scope="row">{formatTooltipPeriod(period)}</th>
                  {series.map(({ key }) => (
                    <td key={key}>
                      {format(column?.bands.find((band) => band.key === key)?.value ?? 0)}
                    </td>
                  ))}
                  {series.length > 1 ? <td>{format(column?.total ?? 0)}</td> : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
