/**
 * `@t3tools/shared/fork/wrapped`: Wrapped's spend from the usage history (QM-625). Fork-owned;
 * fork-infra/README.md, "Patch shape".
 *
 * Upstream's spend slides add up the turns whose token counts T3 Code stored. Pi has stored them
 * only since 2026-12-14, so they miss most of what it ran, while the usage history has all of it
 * and says which sessions were T3 Code's. For each provider on each computer the larger of the two
 * counts, never their sum, which is the rule upstream's machines slide already follows.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  UsageDay,
  type UsageProviderKind,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import type { WrappedHistory, WrappedModel } from "@t3tools/contracts/wrapped";

import { formatUsageDay } from "../usageFormat.ts";
import { usageByComputer } from "../usageMerge.ts";
import { WRAPPED_UNTIL } from "../wrappedEveryone.ts";
import { usageProviderOf, type WrappedMachineSource } from "../wrappedMachines.ts";
import {
  buildWrappedReport,
  supportedTimeZone,
  wrappedFamilyOf,
  type WrappedReport,
} from "../wrappedReport.ts";

const LAST_DAY = new Date(Date.parse(WRAPPED_UNTIL) - 1).toISOString().slice(0, 10);

/** The year's last day ends this late in the westernmost time zone, twelve hours behind UTC. */
export const WRAPPED_SPEND_UNTIL = new Date(
  Date.parse(WRAPPED_UNTIL) + 12 * 3_600_000,
).toISOString();

/**
 * The ids a public list can have for a model that a router or gateway renamed: `auto/opus-5-5` is
 * `claude-opus-5-5`, and `cortex-responses/openai-gpt-6-astra` is `gpt-6-astra`.
 */
export function routedModelIds(id: string): ReadonlyArray<string> {
  const leaf = id.slice(id.lastIndexOf("/") + 1).replace(/^(?:openai|anthropic)-/u, "");
  return /^(?:opus|sonnet|haiku|fable)-\d/u.test(leaf) ? [`claude-${leaf}`] : [leaf];
}

/**
 * Whether a machine's year has our counts. One saved before our fixes lacks them, and so does one
 * rebuilt from an older server's threads, which cannot tell what its turns cost.
 */
export const isCurrentHistory = (history: WrappedHistory) => history.names !== undefined;

/** When the first prompt or priced turn was. T3 Code spent nothing before it. */
export function wrappedStartedAt(histories: ReadonlyArray<WrappedHistory>): number | null {
  const starts = histories.flatMap(({ prompts, spend }) => [
    ...prompts.map(({ at }) => at),
    ...(spend && spend.since > 0 ? [spend.since] : []),
  ]);
  return starts.length === 0 ? null : starts.reduce((least, at) => Math.min(least, at));
}

const dayFormatOf = (timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });

/**
 * The days to ask the usage history for, in the person's own time zone. Upstream asks for UTC
 * days, which puts an American evening's work on the next day and so on the wrong peak day.
 */
export function wrappedUsageWindow(sinceAt: number, timeZone: string): UsageSummaryInput {
  const zone = supportedTimeZone(timeZone);
  return {
    sinceDay: UsageDay.make(formatUsageDay(dayFormatOf(zone), sinceAt)),
    untilDay: UsageDay.make(LAST_DAY),
    timeZone: zone,
  };
}

const add = <K>(sums: Map<K, number>, key: K, usd: number) =>
  sums.set(key, (sums.get(key) ?? 0) + usd);

/** An amount T3 Code spent, on one of the person's own days. */
interface Spent {
  readonly driver: string;
  readonly model: WrappedModel | undefined;
  readonly day: string;
  readonly usd: number;
}

/** Each machine's own turns. One that a moved thread left on two machines counts on one of them. */
function turnsOf(
  sources: ReadonlyArray<WrappedMachineSource>,
  /** What T3 Code spent by provider, and by provider and day, on each environment's computer. */
  ranOn: ReadonlyMap<EnvironmentId, ReadonlyMap<string, number>>,
  dayOf: (at: number) => string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<Spent>> {
  const all = sources.map(({ environmentId, history }) => {
    const ran = ranOn.get(environmentId);
    return {
      environmentId,
      turns: (history.priced ?? []).flatMap(({ t, at, m, d, usd }) => {
        const day = dayOf(at);
        if (day > LAST_DAY) return [];
        const model = m === undefined ? undefined : history.models[m];
        const provider = usageProviderOf(d) ?? "";
        return [
          {
            key: `${history.threads[t]}\n${at}\n${d}`,
            // The usage history that has most of that day most likely has this turn too, and a copy
            // counted on another machine would be added to it. A turn can end the day after its
            // last request, so the provider's whole year decides between equal days.
            onDay: ran?.get(`${provider} ${day}`) ?? 0,
            inYear: ran?.get(provider) ?? 0,
            spent: { driver: d, model, day, usd } satisfies Spent,
          },
        ];
      }),
    };
  });
  const owners = new Map<
    string,
    { readonly environmentId: EnvironmentId; readonly onDay: number; readonly inYear: number }
  >();
  for (const { environmentId, turns } of all) {
    for (const { key, onDay, inYear } of turns) {
      const owner = owners.get(key);
      const better = owner && (onDay - owner.onDay || inYear - owner.inYear);
      // Without a better one, the choice may not follow the order the machines connected in.
      if (!owner || better! > 0 || (better === 0 && environmentId < owner.environmentId)) {
        owners.set(key, { environmentId, onDay, inYear });
      }
    }
  }
  return new Map(
    all.map(({ environmentId, turns }) => [
      environmentId,
      turns.flatMap(({ key, spent }) =>
        owners.get(key)!.environmentId === environmentId ? [spent] : [],
      ),
    ]),
  );
}

/** T3 Code's part of a machine's usage history, with models named as the machine's own list does. */
function historySpent(
  buckets: ReadonlyArray<UsageBucket>,
  names: WrappedHistory["names"] = {},
): ReadonlyArray<Spent> {
  return buckets.flatMap(({ provider, model: id, day, t3CostUsd = 0 }) => {
    if (t3CostUsd <= 0) return [];
    const slug = [id, ...routedModelIds(id)].find((each) => names[each] !== undefined);
    const model =
      slug === undefined
        ? undefined
        : { name: names[slug]!, family: wrappedFamilyOf(provider, slug) };
    return [{ driver: provider, model, day, usd: t3CostUsd }];
  });
}

/** The history with `spent` as its spend. No slide says which thread cost what. */
function withSpent(
  environmentId: EnvironmentId,
  history: WrappedHistory,
  spent: ReadonlyArray<Spent>,
): WrappedHistory {
  const models: WrappedModel[] = [...history.models];
  const indexOf = (model: WrappedModel | undefined) => {
    if (model === undefined) return undefined;
    const known = models.findIndex(({ name }) => name === model.name);
    return known >= 0 ? known : models.push(model) - 1;
  };
  // A thread of the machine's own, because the report keeps only one machine's amount per thread.
  const t = history.threads.length;
  const days = new Map<string, number>();
  const items = Array.from(
    Map.groupBy(spent, ({ driver, model }) => `${driver}\n${model?.name ?? ""}`).values(),
    (list) => {
      const m = indexOf(list[0]!.model);
      for (const { day, usd } of list) add(days, day, usd);
      return {
        t,
        ...(m === undefined ? {} : { m }),
        d: list[0]!.driver,
        usd: list.reduce((total, { usd }) => total + usd, 0),
      };
    },
  );
  const byDay = Array.from(days, ([day, usd]) => [t, Date.parse(day), usd] as const);
  return {
    ...history,
    threads: [...history.threads, `spend ${environmentId}`],
    models,
    spend: {
      since:
        byDay.length === 0 ? 0 : byDay.reduce((least, [, at]) => Math.min(least, at), Infinity),
      items,
      byDay,
    },
  };
}

export interface DiskSpend {
  readonly report: WrappedReport;
  /** The sources with the same spend, so the machines slide adds up to the same total. */
  readonly sources: ReadonlyArray<WrappedMachineSource>;
}

/**
 * The report and its sources with spend from the usage history, or from the turns alone where that
 * was not read. The person's place among other people stays the one that upstream's count earns,
 * because their numbers were counted that way too.
 */
export function withDiskSpend(
  report: WrappedReport,
  sources: ReadonlyArray<WrappedMachineSource>,
  timeZone: string,
): DiskSpend {
  if (sources.every(({ history }) => history.priced === undefined)) return { report, sources };
  const buckets = new Map<EnvironmentId, UsageBucket[]>();
  const computers = usageByComputer(
    sources.flatMap(({ environmentId, label, usage }) =>
      usage === null ? [] : [{ environmentId, label, summary: usage }],
    ),
    USAGE_CONTRACT_VERSION,
    (environmentId, bucket) => {
      const list = buckets.get(environmentId);
      if (list) list.push(bucket);
      else buckets.set(environmentId, [bucket]);
    },
  );
  const dayFormat = dayFormatOf(supportedTimeZone(timeZone));
  const ranOn = new Map<EnvironmentId, ReadonlyMap<string, number>>();
  for (const { environmentIds } of computers) {
    const ran = new Map<string, number>();
    for (const environmentId of environmentIds) {
      // Only one of them has a shared folder's buckets, and the turns can be another's.
      ranOn.set(environmentId, ran);
      for (const { provider, day, t3CostUsd = 0 } of buckets.get(environmentId) ?? []) {
        add(ran, provider, t3CostUsd);
        add(ran, `${provider} ${day}`, t3CostUsd);
      }
    }
  }
  const turns = turnsOf(sources, ranOn, (at) => formatUsageDay(dayFormat, at));
  const larger = new Map<EnvironmentId, ReadonlySet<UsageProviderKind>>();
  for (const { environmentIds, spend } of computers) {
    const counted = new Map<UsageProviderKind | null, number>();
    for (const environmentId of environmentIds) {
      for (const { driver, usd } of turns.get(environmentId) ?? []) {
        add(counted, usageProviderOf(driver), usd);
      }
    }
    const providers = new Set(
      Array.from(spend).flatMap(([provider, { t3Usd }]) =>
        t3Usd > 0 && t3Usd >= (counted.get(provider) ?? 0) ? [provider] : [],
      ),
    );
    for (const environmentId of environmentIds) larger.set(environmentId, providers);
  }
  const replaced = sources.map((source): WrappedMachineSource => {
    const { environmentId, history } = source;
    const isLarger = (provider: UsageProviderKind | null) =>
      provider !== null && larger.get(environmentId)?.has(provider) === true;
    const spent = [
      ...(turns.get(environmentId) ?? []).filter(
        ({ driver }) => !isLarger(usageProviderOf(driver)),
      ),
      ...historySpent(
        (buckets.get(environmentId) ?? []).filter(({ provider }) => isLarger(provider)),
        history.names,
      ),
    ];
    return {
      ...source,
      history: withSpent(environmentId, history, spent),
      // Without prices its turns are missing here, so what it spent is still not complete.
      hasUnreadAgents: source.hasUnreadAgents || history.spend === undefined,
    };
  });
  const histories = replaced.map(({ history }) => history);
  const { spend } = buildWrappedReport(histories, timeZone);
  const { spend: turnSpend, ...rest } = report;
  // Too little is left for the slide. The turns' own spend would contradict the machines.
  if (!spend) return { report: rest, sources: replaced };
  const { topPercent: _, ...counted } = spend;
  const topPercent = turnSpend?.topPercent;
  const since = histories.reduce(
    (least, each) => (each.spend!.since > 0 ? Math.min(least, each.spend!.since) : least),
    Infinity,
  );
  return {
    report: {
      ...rest,
      spend: {
        ...counted,
        // The person's own day already. The report puts a time before 6 AM on the evening before.
        since: new Date(since).toISOString().slice(0, 10),
        ...(topPercent === undefined ? {} : { topPercent }),
      },
    },
    sources: replaced,
  };
}

/** `withDiskSpend` for an atom that follows every connection: it only counts again for new numbers. */
export function makeDiskSpend(
  timeZone: string,
): (report: WrappedReport, sources: ReadonlyArray<WrappedMachineSource>) => DiskSpend {
  let last: { readonly key: ReadonlyArray<unknown>; readonly counted: DiskSpend } | null = null;
  return (report, sources) => {
    const key = [
      report,
      ...sources.flatMap(({ history, usage, hasUnreadAgents, label, kind }) => [
        history,
        usage,
        hasUnreadAgents,
        label,
        kind,
      ]),
    ];
    if (last?.key.length !== key.length || key.some((part, index) => part !== last?.key[index])) {
      last = { key, counted: withDiskSpend(report, sources, timeZone) };
    }
    return last.counted;
  };
}
