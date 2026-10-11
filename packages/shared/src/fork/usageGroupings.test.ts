import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_CONTRACT_VERSION,
  USAGE_MERGE_COMPATIBLE_SINCE,
  type UsageBucket,
  type UsageDay,
  type UsageProviderKind,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import { describe, expect, it } from "vite-plus/test";

import type { DailyTotals, EnvironmentUsage } from "../usageMerge.ts";
import {
  mergeUsage,
  monthlyTotals,
  usageGroupingsOf,
  type PeriodGroupings,
  type UsageGroupings,
} from "./usageGroupings.ts";
import type { ModelFamily } from "./usageModelFamily.ts";

// Fixtures in the shape of upstream's usageMerge.test.ts.
function bucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: "2026-08-07" as UsageDay,
    provider: "claude",
    model: "claude-fable-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    costUsd: 10,
    cacheSavingsUsd: 2,
    costSource: "modelPriced",
    records: 5,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

function summary(
  buckets: readonly UsageBucket[],
  sources: readonly {
    provider: UsageProviderKind;
    hostId: string;
    homePath: string;
    distinctSessions?: number;
  }[],
  contractVersion: number = USAGE_CONTRACT_VERSION,
): UsageSummary {
  return {
    contractVersion,
    readAt: "2026-08-07T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay: "2026-08-01" as UsageDay,
    untilDay: "2026-08-31" as UsageDay,
    buckets,
    sources: sources.map((source) => ({
      fingerprint: {
        hostId: source.hostId,
        provider: source.provider,
        resolvedHomePath: source.homePath,
        volumeId: `vol-${source.hostId}`,
      },
      status: "ok" as const,
      scannedFiles: 1,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: source.distinctSessions ?? 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
    scanDurationMs: 1,
  };
}

function environment(id: string, usageSummary: UsageSummary, label = id): EnvironmentUsage {
  return { environmentId: id as EnvironmentId, label, summary: usageSummary };
}

const tokens = 1160;
const hourStart = "2026-08-07T09:00:00.000Z";

describe("usageGroupingsOf", () => {
  it("groups the same usage by model family across harnesses", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [
              bucket({ hourStart, costUsd: 10 }),
              bucket({ hourStart, provider: "pi", model: "anthropic/claude-opus-5", costUsd: 4 }),
              bucket({ hourStart, provider: "codex", model: "gpt-6-1-sol", costUsd: 6 }),
              bucket({ hourStart, provider: "pi", model: "Tools/summaries", costUsd: 1 }),
              bucket({ hourStart, provider: "muse", model: "muse-wonder-1.0", costUsd: 3 }),
            ],
            [
              { provider: "claude", hostId: "mac", homePath: "/a/.claude" },
              { provider: "codex", hostId: "mac", homePath: "/a/.codex" },
              { provider: "pi", hostId: "mac", homePath: "/a/.pi/agent" },
              { provider: "muse", hostId: "mac", homePath: "/a/.muse" },
            ],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );
    const groupings = usageGroupingsOf(merged);

    expect(groupings.families).toEqual([
      {
        family: "anthropic",
        costUsd: 14,
        totalTokens: 2 * tokens,
        records: 10,
        costShare: 14 / 24,
        tokenShare: 0.4,
      },
      {
        family: "openai",
        costUsd: 6,
        totalTokens: tokens,
        records: 5,
        costShare: 6 / 24,
        tokenShare: 0.2,
      },
      // Muse Code's buckets name Meta's Muse models, so they land in Meta.
      {
        family: "meta",
        costUsd: 3,
        totalTokens: tokens,
        records: 5,
        costShare: 3 / 24,
        tokenShare: 0.2,
      },
      {
        family: "unknown",
        costUsd: 1,
        totalTokens: tokens,
        records: 5,
        costShare: 1 / 24,
        tokenShare: 0.2,
      },
    ]);
    // The harness view of the same usage is upstream's, unchanged.
    expect(merged.providers.map((provider) => [provider.provider, provider.costUsd])).toEqual([
      ["claude", 10],
      ["codex", 6],
      ["pi", 5],
      ["muse", 3],
    ]);
    for (const period of [groupings.daily.get("2026-08-07"), groupings.hourly.get(hourStart)]) {
      expect(period?.byFamily).toEqual(
        new Map([
          ["anthropic", { costUsd: 14, totalTokens: 2 * tokens }],
          ["openai", { costUsd: 6, totalTokens: tokens }],
          ["meta", { costUsd: 3, totalTokens: tokens }],
          ["unknown", { costUsd: 1, totalTokens: tokens }],
        ]),
      );
    }
  });

  it("totals usage per environment, a shared directory under the environment that keeps it", () => {
    const sharedCodex = { provider: "codex" as const, hostId: "nas", homePath: "/shared/.codex" };
    const merged = mergeUsage(
      [
        environment(
          "mac",
          summary(
            [
              bucket({ hourStart, costUsd: 10 }),
              bucket({ hourStart, provider: "codex", model: "gpt-6-1-sol", costUsd: 6 }),
            ],
            [{ provider: "claude", hostId: "mac", homePath: "/mac/.claude" }, sharedCodex],
          ),
          "MacBook",
        ),
        environment(
          "work",
          // The newer scan keeps the shared Codex directory.
          {
            ...summary(
              [
                bucket({ hourStart, provider: "pi", model: "claude-opus-5", costUsd: 2 }),
                bucket({ hourStart, provider: "codex", model: "gpt-6-1-sol", costUsd: 6 }),
              ],
              [{ provider: "pi", hostId: "work", homePath: "/work/.pi/agent" }, sharedCodex],
            ),
            readAt: "2026-08-07T01:00:00.000Z",
          },
          "Work Mac",
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );
    const groupings = usageGroupingsOf(merged);

    expect(groupings.environments).toEqual([
      {
        environmentId: "mac",
        label: "MacBook",
        costUsd: 10,
        totalTokens: tokens,
        records: 5,
        sessions: 1,
        costShare: 10 / 18,
        tokenShare: 1 / 3,
      },
      {
        environmentId: "work",
        label: "Work Mac",
        costUsd: 8,
        totalTokens: 2 * tokens,
        records: 10,
        sessions: 2,
        costShare: 8 / 18,
        tokenShare: 2 / 3,
      },
    ]);
    for (const period of [groupings.daily.get("2026-08-07"), groupings.hourly.get(hourStart)]) {
      expect(period?.byEnvironment).toEqual(
        new Map([
          ["mac", { costUsd: 10, totalTokens: tokens }],
          ["work", { costUsd: 8, totalTokens: 2 * tokens }],
        ]),
      );
    }
  });

  it("counts a newer partial scan's extra cells under the machine that owns the source", () => {
    const source = { provider: "claude" as const, hostId: "mac", homePath: "/home/theo/.claude" };
    const complete = environment(
      "old",
      summary([bucket()], [source], USAGE_MERGE_COMPATIBLE_SINCE),
    );
    const partialSummary = summary(
      [
        bucket({ sourcePath: source.homePath, costUsd: 4, records: 2 }),
        bucket({
          day: "2026-08-08" as UsageDay,
          sourcePath: source.homePath,
          costUsd: 3,
          records: 1,
        }),
      ],
      [{ ...source, distinctSessions: 2 }],
    );
    const partial = environment("new", {
      ...partialSummary,
      readAt: "2026-08-08T01:00:00.000Z",
      sources: partialSummary.sources.map((entry) => ({ ...entry, status: "partial" as const })),
    });

    for (const ordered of [
      [complete, partial],
      [partial, complete],
    ]) {
      const merged = mergeUsage(ordered, USAGE_CONTRACT_VERSION);
      const groupings = usageGroupingsOf(merged);
      // Upstream counts the extra day; Group by: Env counts it on the source's one machine.
      expect(merged.costUsd).toBe(13);
      expect(
        groupings.environments.map(({ environmentId, costUsd, sessions }) => [
          environmentId,
          costUsd,
          sessions,
        ]),
      ).toEqual([["old", 13, 2]]);
      expect(
        new Map(
          [...groupings.daily].map(([day, { byEnvironment }]) => [day, [...byEnvironment.keys()]]),
        ),
      ).toEqual(
        new Map([
          ["2026-08-07", ["old"]],
          ["2026-08-08", ["old"]],
        ]),
      );
    }
  });
});

describe("monthlyTotals", () => {
  it("sums days into calendar months for every grouping", () => {
    const daily: DailyTotals[] = [];
    const byDay = new Map<string, PeriodGroupings>();
    const day = (
      date: string,
      costUsd: number,
      totalTokens: number,
      provider: UsageProviderKind,
      family: ModelFamily,
      environmentId: string,
    ) => {
      daily.push({
        day: date,
        costUsd,
        totalTokens,
        byProvider: new Map([[provider, { costUsd, totalTokens }]]),
      });
      byDay.set(date, {
        byFamily: new Map([[family, { costUsd, totalTokens }]]),
        byEnvironment: new Map([[environmentId as EnvironmentId, { costUsd, totalTokens }]]),
      });
    };
    day("2025-12-31", 1, 10, "claude", "anthropic", "mac");
    day("2026-01-01", 2, 20, "codex", "openai", "work");
    day("2026-01-31", 3, 30, "claude", "anthropic", "work");
    const groupings: UsageGroupings = {
      families: [],
      environments: [],
      daily: byDay,
      hourly: new Map(),
    };

    expect(monthlyTotals(daily, groupings)).toEqual([
      {
        month: "2025-12",
        costUsd: 1,
        totalTokens: 10,
        byProvider: new Map([["claude", { costUsd: 1, totalTokens: 10 }]]),
        byFamily: new Map([["anthropic", { costUsd: 1, totalTokens: 10 }]]),
        byEnvironment: new Map([["mac", { costUsd: 1, totalTokens: 10 }]]),
      },
      {
        month: "2026-01",
        costUsd: 5,
        totalTokens: 50,
        byProvider: new Map([
          ["codex", { costUsd: 2, totalTokens: 20 }],
          ["claude", { costUsd: 3, totalTokens: 30 }],
        ]),
        byFamily: new Map([
          ["openai", { costUsd: 2, totalTokens: 20 }],
          ["anthropic", { costUsd: 3, totalTokens: 30 }],
        ]),
        byEnvironment: new Map([["work", { costUsd: 5, totalTokens: 50 }]]),
      },
    ]);
  });
});
