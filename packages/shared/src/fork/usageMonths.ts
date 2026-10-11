// @effect-diagnostics globalDate:off -- Usage windows are calendar days in the viewer's zone, derived from wall-clock "now" via Intl.
/**
 * Calendar-month windows and labels for the Usage page's 13 Mo period. Fork-owned; builds on
 * upstream's `makeWindow` so the window keeps the viewer's zone and today's date.
 */
import { UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";

import { makeWindow } from "../usageFormat.ts";

const monthFormatters = new Map<string, Intl.DateTimeFormat>();

function formatMonth(
  month: string,
  locale: string | undefined,
  options: Pick<Intl.DateTimeFormatOptions, "month" | "year">,
): string {
  const [year, monthOfYear] = month.split("-").map((part) => Number(part));
  if (year === undefined || monthOfYear === undefined) return month;
  const date = new Date(Date.UTC(year, monthOfYear - 1, 1));
  if (Number.isNaN(date.getTime())) return month;
  // Like upstream's day labels: English, and no locale, read as en-US.
  const intlLocale = locale === undefined || locale === "en" ? "en-US" : locale;
  const key = JSON.stringify([intlLocale, options]);
  let formatter = monthFormatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(intlLocale, { timeZone: "UTC", ...options });
    monthFormatters.set(key, formatter);
  }
  return formatter.format(date);
}

/** A `YYYY-MM` month as its short name and two-digit year ("Dec 25" in English). */
export function formatMonthShort(month: string, locale?: string): string {
  return formatMonth(month, locale, { month: "short", year: "2-digit" });
}

/** A `YYYY-MM` month in full ("December 2025" in English). */
export function formatMonthLong(month: string, locale?: string): string {
  return formatMonth(month, locale, { month: "long", year: "numeric" });
}

/** Every `YYYY-MM` month the days `sinceDay` through `untilDay` touch, oldest first. */
export function enumerateMonths(sinceDay: string, untilDay: string): readonly string[] {
  const months: string[] = [];
  const [sinceYear = 0, sinceMonth = 1] = sinceDay.split("-").map((part) => Number(part));
  const [untilYear = 0, untilMonth = 1] = untilDay.split("-").map((part) => Number(part));
  const last = untilYear * 12 + untilMonth - 1;
  for (let index = sinceYear * 12 + sinceMonth - 1; index <= last; index += 1) {
    months.push(`${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`);
  }
  return months;
}

/** The first day of the calendar month `months - 1` months before `untilDay`'s month. */
function monthsWindowStart(untilDay: string, months: number): string {
  const [year = 0, month = 1] = untilDay.split("-").map((part) => Number.parseInt(part, 10));
  return new Date(Date.UTC(year, month - months, 1)).toISOString().slice(0, 10);
}

/**
 * A daily window of `months` calendar months in the viewer's zone: from the first of the month
 * `months - 1` months back through today, so the current month is month-to-date.
 */
export function makeMonthsWindow(months: number, now = new Date()): UsageSummaryInput {
  const today = makeWindow(1, now);
  return { ...today, sinceDay: UsageDay.make(monthsWindowStart(today.untilDay, months)) };
}

/** Whether a window is the `months`-month window `makeMonthsWindow` builds. */
export function isMonthsWindow(window: UsageSummaryInput, months: number): boolean {
  return (
    window.resolution === "day" && window.sinceDay === monthsWindowStart(window.untilDay, months)
  );
}
