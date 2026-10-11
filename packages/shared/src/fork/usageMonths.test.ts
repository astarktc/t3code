// @effect-diagnostics globalDate:off -- A fixed instant keeps calendar-window assertions deterministic.
import { describe, expect, it, vi } from "vite-plus/test";

import { makeWindow } from "../usageFormat.ts";
import {
  enumerateMonths,
  formatMonthShort,
  isMonthsWindow,
  makeMonthsWindow,
} from "./usageMonths.ts";

describe("monthly usage window", () => {
  it("runs from the first of the month a year back through today in the viewer's zone", () => {
    const resolved = new Intl.DateTimeFormat().resolvedOptions();
    const resolvedOptions = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockReturnValue({ ...resolved, timeZone: "America/Chicago" });

    try {
      // Already New Year in UTC, still Dec 31 in Chicago.
      const now = new Date("2027-01-01T03:00:00.000Z");
      const window = makeMonthsWindow(13, now);

      expect(window).toEqual({
        sinceDay: "2025-12-01",
        untilDay: "2026-12-31",
        timeZone: "America/Chicago",
        resolution: "day",
      });
      expect(enumerateMonths(window.sinceDay, window.untilDay)).toEqual([
        "2025-12",
        "2026-01",
        "2026-02",
        "2026-03",
        "2026-04",
        "2026-05",
        "2026-06",
        "2026-07",
        "2026-08",
        "2026-09",
        "2026-10",
        "2026-11",
        "2026-12",
      ]);
      expect(isMonthsWindow(window, 13)).toBe(true);
      expect(isMonthsWindow(makeWindow(90, now), 13)).toBe(false);
    } finally {
      resolvedOptions.mockRestore();
    }
  });

  it("labels a month with its short name and two-digit year", () => {
    expect(formatMonthShort("2025-12")).toBe("Dec 25");
    expect(formatMonthShort("2026-01", "de")).toBe("Jan. 26");
  });
});
