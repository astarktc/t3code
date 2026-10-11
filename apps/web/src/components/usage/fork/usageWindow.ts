import { makeMonthsWindow } from "@t3tools/shared/fork/usage";
import { makeWindow as makeUpstreamWindow } from "@t3tools/shared/usageFormat";

import { MONTHS_WINDOW_DAYS, MONTHS_WINDOW_MONTHS } from "./usageViewOptions";

/**
 * Upstream's `makeWindow` for the Usage page, which imports this one in its place: the 13 Mo
 * period's `windowDays` (`MONTHS_WINDOW_DAYS`) builds the calendar-month window, every other
 * period upstream's own.
 */
export function makeWindow(
  ...args: Parameters<typeof makeUpstreamWindow>
): ReturnType<typeof makeUpstreamWindow> {
  const [days, now] = args;
  return days === MONTHS_WINDOW_DAYS
    ? makeMonthsWindow(MONTHS_WINDOW_MONTHS, now)
    : makeUpstreamWindow(...args);
}
