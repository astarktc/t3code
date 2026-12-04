import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildChart, buildPeriodColumns } from "./UsageProviderChart";
import { seriesFor } from "./usageProviders";

describe("buildPeriodColumns", () => {
  const days = ["2026-08-01", "2026-08-02", "2026-08-03"];
  const byDay = new Map([
    [
      "2026-08-01",
      {
        day: "2026-08-01",
        costUsd: 42,
        totalTokens: 420,
        byProvider: new Map([
          ["codex" as const, { costUsd: 10, totalTokens: 100 }],
          ["claude" as const, { costUsd: 20, totalTokens: 200 }],
          ["pi" as const, { costUsd: 5, totalTokens: 50 }],
          ["muse" as const, { costUsd: 7, totalTokens: 70 }],
        ]),
        byEnvironment: new Map([
          [EnvironmentId.make("work"), { costUsd: 17, totalTokens: 170 }],
          [EnvironmentId.make("mbp"), { costUsd: 25, totalTokens: 250 }],
        ]),
        byFamily: new Map([
          ["anthropic" as const, { costUsd: 25, totalTokens: 250 }],
          ["openai" as const, { costUsd: 10, totalTokens: 100 }],
          ["meta" as const, { costUsd: 7, totalTokens: 70 }],
        ]),
      },
    ],
    [
      "2026-08-03",
      {
        day: "2026-08-03",
        costUsd: 5,
        totalTokens: 50,
        byProvider: new Map([["claude" as const, { costUsd: 5, totalTokens: 50 }]]),
        byEnvironment: new Map([[EnvironmentId.make("mbp"), { costUsd: 5, totalTokens: 50 }]]),
        byFamily: new Map([["anthropic" as const, { costUsd: 5, totalTokens: 50 }]]),
      },
    ],
  ]);

  it("keeps band values absolute rather than cumulative", () => {
    const [first] = buildPeriodColumns(days, byDay, "cost");

    expect(first?.bands).toEqual([
      { key: "codex", value: 10 },
      { key: "claude", value: 20 },
      { key: "grok", value: 0 },
      { key: "cursor", value: 0 },
      { key: "opencode", value: 0 },
      { key: "antigravity", value: 0 },
      { key: "pi", value: 5 },
      { key: "muse", value: 7 },
    ]);
  });

  it("plots model families from the same days when grouped by model", () => {
    const columns = buildPeriodColumns(days, byDay, "cost", "family");

    expect(columns.map((column) => column.total)).toEqual([42, 0, 5]);
    expect(columns[0]?.bands.filter((band) => band.value > 0)).toEqual([
      { key: "anthropic", value: 25 },
      { key: "openai", value: 10 },
      { key: "meta", value: 7 },
    ]);
  });

  it("plots environments from the same days when grouped by env", () => {
    const environments = seriesFor("environment", [
      { environmentId: EnvironmentId.make("work"), label: "Work Mac" },
      { environmentId: EnvironmentId.make("mbp"), label: "MacBook" },
    ]);
    const columns = buildPeriodColumns(days, byDay, "cost", "environment", environments);

    expect(columns.map((column) => column.total)).toEqual([42, 0, 5]);
    expect(columns[0]?.bands).toEqual([
      { key: "mbp", value: 25 },
      { key: "work", value: 17 },
    ]);
  });
});

describe("buildChart", () => {
  const byDay = new Map([
    [
      "2026-08-01",
      {
        day: "2026-08-01",
        costUsd: 2,
        totalTokens: 2,
        byProvider: new Map([["claude" as const, { costUsd: 2, totalTokens: 2 }]]),
        byEnvironment: new Map(),
        byFamily: new Map([["anthropic" as const, { costUsd: 2, totalTokens: 2 }]]),
      },
    ],
  ]);
  const claude = seriesFor("harness").filter(({ key }) => key === "claude");

  it("keeps token ticks on whole counts for low-volume periods", () => {
    const tokens = buildChart(["2026-08-01"], byDay, "tokens", "harness", claude, new Set());
    const cost = buildChart(["2026-08-01"], byDay, "cost", "harness", claude, new Set());

    expect(tokens.scale.ticks).toEqual([0, 1, 2]);
    expect(cost.scale.ticks).toEqual([0, 0.5, 1, 1.5, 2]);
  });

  it("keeps cost ticks on whole cents so labels stay distinct", () => {
    const oneCentDay = new Map([
      [
        "2026-08-01",
        {
          day: "2026-08-01",
          costUsd: 0.01,
          totalTokens: 10,
          byProvider: new Map([["claude" as const, { costUsd: 0.01, totalTokens: 10 }]]),
          byEnvironment: new Map(),
          byFamily: new Map([["anthropic" as const, { costUsd: 0.01, totalTokens: 10 }]]),
        },
      ],
    ]);
    const { scale } = buildChart(["2026-08-01"], oneCentDay, "cost", "harness", claude, new Set());

    expect(scale.ticks).toEqual([0, 0.01]);
  });
});
