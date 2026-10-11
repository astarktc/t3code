/**
 * Usage by model family and by environment, and calendar-month totals. Fork-owned: upstream's
 * `mergeUsage` reports to a `UsageMergeObserver` from its own claim and bucket loop, and this
 * module's `mergeUsage` keeps the result beside the merged object for `usageGroupingsOf`.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageBucket, UsageProviderKind } from "@t3tools/contracts/usage";

import {
  mergeUsage as mergeUsageByHarness,
  type DailyTotals,
  type EnvironmentUsage,
  type MergedUsage,
} from "../usageMerge.ts";
import { modelFamily, type ModelFamily } from "./usageModelFamily.ts";

/** What `mergeUsage` reports while it merges. */
export interface UsageMergeObserver {
  /** A newer partial scan's cell that the owning scan lacks; `owner` owns its source. */
  supplemental(bucket: UsageBucket, owner: EnvironmentUsage): void;
  /** An environment's owned sessions per provider, reported before its buckets. */
  environment(
    environment: EnvironmentUsage,
    sessionsByProvider: ReadonlyMap<UsageProviderKind, number>,
  ): void;
  /** One counted bucket of `environment`'s owned contribution and its processed tokens. */
  bucket(bucket: UsageBucket, environment: EnvironmentUsage, tokens: number): void;
}

export interface PeriodValue {
  readonly costUsd: number;
  readonly totalTokens: number;
}

/**
 * One model family's share, across every harness that ran its models. Families carry no
 * session count: a session can use models from several families.
 */
export interface FamilyTotals {
  readonly family: ModelFamily;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

/**
 * One environment's (machine's) share. A source read by several environments counts once,
 * under the environment whose scan is kept.
 */
export interface EnvironmentTotals {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly records: number;
  readonly sessions: number;
  readonly costShare: number;
  readonly tokenShare: number;
}

/** A day's or an hour's usage by family and by environment. */
export interface PeriodGroupings {
  readonly byFamily: ReadonlyMap<ModelFamily, PeriodValue>;
  readonly byEnvironment: ReadonlyMap<EnvironmentId, PeriodValue>;
}

export interface UsageGroupings {
  /** Largest cost first. */
  readonly families: readonly FamilyTotals[];
  /** Largest cost first; environments without usage or sessions are absent. */
  readonly environments: readonly EnvironmentTotals[];
  /** By `DailyTotals.day`. */
  readonly daily: ReadonlyMap<string, PeriodGroupings>;
  /** By `HourlyTotals.hourStart`. */
  readonly hourly: ReadonlyMap<string, PeriodGroupings>;
}

/** A calendar month's totals (`YYYY-MM`), summed from its days, in every grouping. */
export interface MonthlyTotals extends PeriodGroupings {
  readonly month: string;
  readonly costUsd: number;
  readonly totalTokens: number;
  readonly byProvider: ReadonlyMap<UsageProviderKind, PeriodValue>;
}

const EMPTY_GROUPINGS: UsageGroupings = {
  families: [],
  environments: [],
  daily: new Map(),
  hourly: new Map(),
};

function addPeriodValue<K>(
  byKey: Map<K, { costUsd: number; totalTokens: number }>,
  key: K,
  costUsd: number,
  totalTokens: number,
): void {
  const entry = byKey.get(key) ?? { costUsd: 0, totalTokens: 0 };
  entry.costUsd += costUsd;
  entry.totalTokens += totalTokens;
  byKey.set(key, entry);
}

interface MutablePeriodGroupings {
  readonly byFamily: Map<ModelFamily, { costUsd: number; totalTokens: number }>;
  readonly byEnvironment: Map<EnvironmentId, { costUsd: number; totalTokens: number }>;
}

function periodGroupings(
  byPeriod: Map<string, MutablePeriodGroupings>,
  period: string,
): MutablePeriodGroupings {
  let entry = byPeriod.get(period);
  if (entry === undefined) {
    entry = { byFamily: new Map(), byEnvironment: new Map() };
    byPeriod.set(period, entry);
  }
  return entry;
}

/** Collects the groupings of one merge; `result` reads them against the merged totals. */
function collectUsageGroupings(): UsageMergeObserver & {
  readonly result: (merged: MergedUsage) => UsageGroupings;
} {
  const supplementalOwners = new Map<UsageBucket, EnvironmentUsage>();
  const familyByModel = new Map<string, ModelFamily>();
  const families = new Map<
    ModelFamily,
    { costUsd: number; totalTokens: number; records: number }
  >();
  const environments = new Map<
    EnvironmentId,
    { label: string; costUsd: number; totalTokens: number; records: number; sessions: number }
  >();
  const daily = new Map<string, MutablePeriodGroupings>();
  const hourly = new Map<string, MutablePeriodGroupings>();

  const environmentTotals = (environment: EnvironmentUsage) => {
    let totals = environments.get(environment.environmentId);
    if (totals === undefined) {
      totals = { label: environment.label, costUsd: 0, totalTokens: 0, records: 0, sessions: 0 };
      environments.set(environment.environmentId, totals);
    }
    return totals;
  };
  const familyOf = (model: string): ModelFamily => {
    let family = familyByModel.get(model);
    if (family === undefined) {
      family = modelFamily(model);
      familyByModel.set(model, family);
    }
    return family;
  };

  return {
    supplemental(bucket, owner) {
      supplementalOwners.set(bucket, owner);
    },
    environment(environment, sessionsByProvider) {
      const totals = environmentTotals(environment);
      for (const sessions of sessionsByProvider.values()) totals.sessions += sessions;
    },
    bucket(bucket, environment, tokens) {
      const familyKey = familyOf(bucket.model);
      const family = families.get(familyKey) ?? { costUsd: 0, totalTokens: 0, records: 0 };
      family.costUsd += bucket.costUsd;
      family.totalTokens += tokens;
      family.records += bucket.records;
      families.set(familyKey, family);

      // A later partial scan's extra cells belong to the machine that owns the source.
      const owner = supplementalOwners.get(bucket) ?? environment;
      const ownerTotals = environmentTotals(owner);
      ownerTotals.costUsd += bucket.costUsd;
      ownerTotals.totalTokens += tokens;
      ownerTotals.records += bucket.records;

      const periods = [periodGroupings(daily, bucket.day)];
      if (bucket.hourStart !== undefined) periods.push(periodGroupings(hourly, bucket.hourStart));
      for (const period of periods) {
        addPeriodValue(period.byFamily, familyKey, bucket.costUsd, tokens);
        addPeriodValue(period.byEnvironment, owner.environmentId, bucket.costUsd, tokens);
      }
    },
    result({ costUsd, totalTokens }) {
      const costShare = (value: number) => (costUsd === 0 ? 0 : value / costUsd);
      const tokenShare = (value: number) => (totalTokens === 0 ? 0 : value / totalTokens);
      return {
        families: [...families]
          .map(([family, totals]) => ({
            family,
            ...totals,
            costShare: costShare(totals.costUsd),
            tokenShare: tokenShare(totals.totalTokens),
          }))
          .sort((a, b) => b.costUsd - a.costUsd),
        environments: [...environments]
          .filter(
            ([, totals]) =>
              totals.records !== 0 ||
              totals.costUsd !== 0 ||
              totals.totalTokens !== 0 ||
              totals.sessions !== 0,
          )
          .map(([environmentId, totals]) => ({
            environmentId,
            ...totals,
            costShare: costShare(totals.costUsd),
            tokenShare: tokenShare(totals.totalTokens),
          }))
          .sort((a, b) => b.costUsd - a.costUsd),
        daily,
        hourly,
      };
    },
  };
}

const groupingsByMerged = new WeakMap<MergedUsage, UsageGroupings>();

/**
 * Upstream's `mergeUsage`, keeping the family and environment groupings of the same merge for
 * `usageGroupingsOf`. Imported in place of upstream's where the web client merges usage.
 */
export function mergeUsage(
  environments: readonly EnvironmentUsage[],
  expectedContractVersion: number,
): MergedUsage {
  const collector = collectUsageGroupings();
  const merged = mergeUsageByHarness(environments, expectedContractVersion, collector);
  groupingsByMerged.set(merged, collector.result(merged));
  return merged;
}

/** The groupings of a merge made by this module's `mergeUsage`; empty for any other. */
export function usageGroupingsOf(merged: MergedUsage): UsageGroupings {
  return groupingsByMerged.get(merged) ?? EMPTY_GROUPINGS;
}

/**
 * Sums days into calendar months, oldest first. Days are already zone-local, so a day's month
 * is its `YYYY-MM` prefix. Months without a day of usage are absent.
 */
export function monthlyTotals(
  daily: readonly DailyTotals[],
  groupings: UsageGroupings,
): readonly MonthlyTotals[] {
  const byMonth = new Map<
    string,
    MutablePeriodGroupings & {
      month: string;
      costUsd: number;
      totalTokens: number;
      byProvider: Map<UsageProviderKind, { costUsd: number; totalTokens: number }>;
    }
  >();
  for (const day of daily) {
    const key = day.day.slice(0, 7);
    const month = byMonth.get(key) ?? {
      month: key,
      costUsd: 0,
      totalTokens: 0,
      byProvider: new Map(),
      byFamily: new Map(),
      byEnvironment: new Map(),
    };
    month.costUsd += day.costUsd;
    month.totalTokens += day.totalTokens;
    for (const [provider, totals] of day.byProvider) {
      addPeriodValue(month.byProvider, provider, totals.costUsd, totals.totalTokens);
    }
    const dayGroupings = groupings.daily.get(day.day);
    for (const [family, totals] of dayGroupings?.byFamily ?? []) {
      addPeriodValue(month.byFamily, family, totals.costUsd, totals.totalTokens);
    }
    for (const [environmentId, totals] of dayGroupings?.byEnvironment ?? []) {
      addPeriodValue(month.byEnvironment, environmentId, totals.costUsd, totals.totalTokens);
    }
    byMonth.set(key, month);
  }
  return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
}
