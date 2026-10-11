/**
 * Options, labels and stored preference fields of our Usage views (Group by, 13 Mo). Fork-owned;
 * upstream's usageShortcuts, usagePagePreferences and KeybindingsSettings.logic spread them in.
 */
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

const USAGE_GROUP_BY_VALUES = ["harness", "family", "environment"] as const;

/** What the summary rows, the chart and the period table are keyed by. */
export type UsageGroupBy = (typeof USAGE_GROUP_BY_VALUES)[number];

export function isUsageGroupBy(value: string | null | undefined): value is UsageGroupBy {
  return USAGE_GROUP_BY_VALUES.some((option) => option === value);
}

export const GROUP_BY_OPTIONS = [
  { value: "harness", label: msg("Harness"), command: "usage.group.harness" },
  { value: "family", label: msg("Model"), command: "usage.group.family" },
  { value: "environment", label: msg("Env"), command: "usage.group.environment" },
] as const satisfies readonly {
  value: UsageGroupBy;
  label: string;
  command: KeybindingCommand;
}[];

/**
 * The 13 Mo period's `windowDays`: its window runs from the first of the month a year back
 * through today, so it is at most 396 days long. Windows are built from it, never by counting.
 */
export const MONTHS_WINDOW_DAYS = 396;
/** Calendar months the 13 Mo period covers, the current one month-to-date. */
export const MONTHS_WINDOW_MONTHS = 13;

export const MONTHS_WINDOW_OPTION = {
  days: MONTHS_WINDOW_DAYS,
  label: msg("13 Mo"),
  command: "usage.period.year",
} as const;

// Whole labels: search titles keep the encoded message, which cannot nest another one.
export const FORK_USAGE_COMMAND_LABELS = {
  "usage.group.harness": msg("Usage: Group by: Harness"),
  "usage.group.family": msg("Usage: Group by: Model"),
  "usage.group.environment": msg("Usage: Group by: Env"),
  "usage.period.year": msg("Usage: Period: 13 Mo"),
} as const satisfies Partial<Record<KeybindingCommand, string>>;

/** Stored with the other Usage page preferences (`t3code:usage-page-preferences:v1`). */
export const FORK_USAGE_PREFERENCE_FIELDS = {
  /** Absent in preferences saved before grouping existed; reads as harness. */
  groupBy: Schema.optionalKey(Schema.Literals(USAGE_GROUP_BY_VALUES)),
};
