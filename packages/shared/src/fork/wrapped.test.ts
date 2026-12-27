import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { USAGE_CONTRACT_VERSION, type UsageSummary } from "@t3tools/contracts/usage";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { type WrappedMachineSource, wrappedMachines } from "../wrappedMachines.ts";
import { buildWrappedReport } from "../wrappedReport.ts";
import { makeDiskSpend, withDiskSpend, wrappedStartedAt, wrappedUsageWindow } from "./wrapped.ts";

const ZONE = "America/Chicago";

type Turn = readonly [thread: string, provider: string, endedAt: string, usd: number];
type Row = readonly [day: string, provider: string, model: string, usd: number, t3Usd: number];

/** A machine with 25 prompts on August 18, some priced turns, and what its agents have on disk. */
function machine(
  id: string,
  { turns = [], disk }: { turns?: ReadonlyArray<Turn>; disk?: ReadonlyArray<Row> },
  spend?: WrappedHistory["spend"],
): WrappedMachineSource {
  const threads = ["prompts", ...new Set(turns.map(([thread]) => thread))];
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    kind: "laptop",
    history: {
      threads,
      models: [{ name: "Opus 5.5", family: "claude" }],
      prompts: Array.from({ length: 25 }, (_, index) => ({
        t: 0,
        at: Date.parse("2026-08-18T16:00:00Z") + index * 60_000,
        f: "claude" as const,
        m: 0,
      })),
      settled: [],
      turns: [],
      tasks: [],
      names: { "claude-opus-5-5": "Opus 5.5", "gpt-6-astra": "GPT-6 Astra" },
      priced: turns.map(([thread, d, endedAt, usd]) => ({
        t: threads.indexOf(thread),
        at: Date.parse(endedAt),
        m: 0,
        d,
        usd,
      })),
      ...(spend ? { spend } : {}),
    },
    usage:
      disk === undefined
        ? null
        : ({
            contractVersion: USAGE_CONTRACT_VERSION,
            readAt: "2026-12-27T00:00:00.000Z",
            sources: Array.from(new Set(disk.map(([, provider]) => provider)), (provider) => ({
              fingerprint: {
                hostId: id,
                provider,
                resolvedHomePath: `/${provider}`,
                volumeId: "1",
              },
              status: "ok",
              distinctSessions: 1,
            })),
            buckets: disk.map(([day, provider, model, costUsd, t3CostUsd]) => ({
              day,
              provider,
              model,
              sourcePath: `/${provider}`,
              costUsd,
              t3CostUsd,
            })),
          } as unknown as UsageSummary),
    hasUnreadAgents: false,
  };
}

/** Both slides' numbers. They have to state the same total. */
function wrapped(sources: ReadonlyArray<WrappedMachineSource>, zone = ZONE) {
  const counted = withDiskSpend(
    buildWrappedReport(
      sources.map(({ history }) => history),
      zone,
    ),
    sources,
    zone,
  );
  const { spend } = counted.report;
  const machines = wrappedMachines(counted.sources);
  if (spend) expect(machines?.t3Usd).toBeCloseTo(spend.totalUsd, 6);
  return { spend, machines };
}

const OPUS = "anthropic/claude-opus-5-5";

describe("withDiskSpend", () => {
  it("counts what T3 Code ran before its turns stored a token count", () => {
    const { spend, machines } = wrapped([
      machine("work", {
        turns: [
          ["a", "pi", "2026-12-15T18:00:00Z", 40],
          ["b", "codex", "2026-12-15T18:00:00Z", 30],
        ],
        disk: [
          ["2026-08-18", "pi", OPUS, 500, 500],
          ["2026-11-06", "pi", "cortex-responses/openai-gpt-6-astra", 900, 900],
          ["2026-11-06", "pi", OPUS, 60, 0],
          ["2026-12-15", "pi", "Tools/summaries", 100, 100],
          // Some transcripts are gone, so the turns know more.
          ["2026-12-15", "codex", "gpt-6-astra", 10, 10],
        ],
      }),
      machine("home", { disk: [["2026-11-06", "pi", OPUS, 200, 200]] }),
    ]);
    expect(spend).toEqual({
      since: "2026-08-18",
      until: "2026-12-15",
      totalUsd: 1730,
      models: [
        { model: { name: "GPT-6 Astra", family: "codex" }, usd: 900 },
        { model: { name: "Opus 5.5", family: "claude" }, usd: 730 },
      ],
      restUsd: 100,
      recentUsd: 130,
      peakDay: { day: "2026-11-06", usd: 1100 },
    });
    expect(machines?.usd).toBe(1790);
  });

  it("counts a turn that a moved thread left on two machines once", () => {
    const moved: Turn = ["moved", "pi", "2026-12-15T18:00:00Z", 30];
    const { spend } = wrapped([
      machine("from", { turns: [moved, ["moved", "pi", "2026-12-16T18:00:00Z", 5]] }),
      machine("to", { turns: [moved], disk: [["2026-12-15", "pi", OPUS, 40, 40]] }),
    ]);
    expect(spend?.totalUsd).toBe(45);
  });

  it("counts that turn where the usage history of its day is, in either order", () => {
    const moved: Turn = ["moved", "pi", "2026-12-15T18:00:00Z", 30];
    const both = [
      machine("from", {
        turns: [moved, ["own", "pi", "2026-12-16T18:00:00Z", 20]],
        disk: [["2026-08-20", "pi", OPUS, 45, 45]],
      }),
      machine("to", { turns: [moved], disk: [["2026-12-15", "pi", OPUS, 40, 40]] }),
    ];
    expect(wrapped(both).spend?.totalUsd).toBe(85);
    expect(wrapped(both.toReversed()).spend?.totalUsd).toBe(85);
  });

  it("knows the usage history of every environment on a computer", () => {
    const moved: Turn = ["moved", "pi", "2026-12-15T18:00:00Z", 30];
    const disk: ReadonlyArray<Row> = [["2026-12-15", "pi", OPUS, 40, 40]];
    const app = machine("app", { turns: [moved], disk });
    const server = machine("server", { turns: [moved], disk });
    // Both read one folder, so only one of them is counted for it.
    const shared = { ...server, usage: structuredClone(app.usage) };
    const unread = machine("a-laptop", { turns: [moved] });
    for (const sources of [
      [app, shared, unread],
      [unread, { ...app, history: machine("app", {}).history }, shared],
      [unread, shared, { ...app, history: machine("app", {}).history }],
    ]) {
      expect(wrapped(sources).spend?.totalUsd).toBe(40);
    }
  });

  it("puts a turn on the same machine whatever order they connected in", () => {
    const moved: Turn = ["moved", "pi", "2026-12-15T18:00:00Z", 30];
    const both = [
      machine("a", { turns: [moved] }),
      machine("b", { turns: [moved, ["own", "pi", "2026-12-15T18:00:00Z", 20]] }),
    ];
    const cards = (sources: typeof both) =>
      wrapped(sources).machines?.list.map(({ label, t3Usd }) => [label, t3Usd]);
    expect(cards(both)).toEqual([
      ["a", 30],
      ["b", 20],
    ]);
    expect(cards(both.toReversed())).toEqual(cards(both));
  });

  it("keeps each provider of a thread on the days it ran", () => {
    const { spend } = wrapped([
      machine("work", {
        turns: [
          ["switched", "pi", "2026-08-20T18:00:00Z", 90],
          ["switched", "codex", "2026-12-15T18:00:00Z", 10],
        ],
        disk: [["2026-08-20", "pi", OPUS, 100, 100]],
      }),
    ]);
    expect(spend).toMatchObject({
      totalUsd: 110,
      recentUsd: 10,
      peakDay: { day: "2026-08-20", usd: 100 },
    });
  });

  it("puts evening turns on the person's own day, to the end of the last one", () => {
    const { spend } = wrapped([
      machine("work", {
        turns: [
          // 9 PM on November 21, on December 21 and on December 22 in Chicago.
          ["a", "codex", "2026-11-22T03:00:00Z", 7],
          ["a", "codex", "2026-12-22T03:00:00Z", 20],
          ["a", "codex", "2026-12-23T03:00:00Z", 1000],
        ],
        disk: [["2026-11-21", "pi", OPUS, 30, 30]],
      }),
    ]);
    expect(spend).toMatchObject({
      totalUsd: 57,
      recentUsd: 20,
      until: "2026-12-21",
      peakDay: { day: "2026-11-21", usd: 37 },
    });
  });

  it("counts turns on the person's own days while no usage history could be read", () => {
    const { spend } = wrapped([
      machine(
        "work",
        {
          turns: [
            ["a", "pi", "2026-11-22T03:00:00Z", 30],
            ["a", "pi", "2026-12-22T03:00:00Z", 20],
          ],
        },
        {
          since: Date.parse("2026-11-22T03:00:00Z"),
          items: [{ t: 1, m: 0, d: "pi", usd: 30 }],
          byDay: [[1, Date.parse("2026-11-22"), 30]],
        },
      ),
    ]);
    expect(spend).toMatchObject({
      totalUsd: 50,
      recentUsd: 20,
      peakDay: { day: "2026-11-21", usd: 30 },
    });
  });

  it("drops the slide when too little is left in the person's own year", () => {
    const { spend, machines } = wrapped(
      [
        machine(
          "work",
          {
            // 5 AM on December 22 in Tokyo.
            turns: [["a", "pi", "2026-12-21T20:00:00Z", 30]],
            disk: [["2026-12-15", "codex", "gpt-6-astra", 10, 10]],
          },
          {
            since: Date.parse("2026-12-21T20:00:00Z"),
            items: [{ t: 1, m: 0, d: "pi", usd: 30 }],
            byDay: [[1, Date.parse("2026-12-21"), 30]],
          },
        ),
      ],
      "Asia/Tokyo",
    );
    expect(spend).toBeUndefined();
    expect(machines?.t3Usd).toBe(10);
  });

  it("claims no exact share while a machine too small for a card could not be read", () => {
    const priced = { since: 1, items: [], byDay: [] };
    const work = machine("work", { disk: [["2026-12-15", "pi", OPUS, 40, 40]] }, priced);
    const idle = machine("idle", {}, priced);
    const pc = machine("pc", { turns: [["a", "pi", "2026-12-15T18:00:00Z", 0.8]] }, priced);
    expect(wrapped([work, idle]).machines?.isComplete).toBe(true);
    expect(wrapped([work, pc]).machines?.isComplete).toBe(false);
  });

  it("claims no exact share for a machine that had no prices for its turns", () => {
    const work = machine("work", { disk: [["2026-12-15", "pi", OPUS, 40, 40]] });
    expect(wrapped([work]).machines?.isComplete).toBe(false);
  });

  it("follows a machine's new name", () => {
    const spent = makeDiskSpend(ZONE);
    const work = machine("work", { disk: [["2026-12-15", "pi", OPUS, 40, 40]] });
    const report = buildWrappedReport([work.history], ZONE);
    expect(spent(report, [work])).toBe(spent(report, [{ ...work }]));
    expect(spent(report, [{ ...work, label: "Desk" }]).sources[0]?.label).toBe("Desk");
  });

  it("adds machines too small for a card to both totals", () => {
    const { machines } = wrapped([
      machine("work", { disk: [["2026-12-15", "pi", OPUS, 40, 40]] }),
      machine("pc", { disk: [["2026-12-15", "pi", OPUS, 0.79, 0.79]] }),
    ]);
    expect(machines?.list.map(({ label }) => label)).toEqual(["work"]);
    expect(machines?.t3Usd).toBeCloseTo(40.79, 6);
  });

  it("claims no place among people whose spend was counted from turns", () => {
    const { spend } = wrapped([
      machine(
        "work",
        { disk: [["2026-12-15", "pi", OPUS, 9000, 9000]] },
        {
          since: Date.parse("2026-12-15T10:00:00Z"),
          items: [{ t: 0, m: 0, d: "pi", usd: 40 }],
          byDay: [[0, Date.parse("2026-12-15"), 40]],
        },
      ),
    ]);
    expect(spend?.recentUsd).toBe(9000);
    expect(spend?.topPercent).toBeUndefined();
  });
});

it("asks for the person's own days, from the first prompt", () => {
  const { history } = machine("work", {});
  // 9 PM on August 17 in Chicago.
  const prompts = [{ ...history.prompts[0]!, at: Date.parse("2026-08-18T02:00:00Z") }];
  expect(wrappedUsageWindow(wrappedStartedAt([{ ...history, prompts }])!, ZONE)).toEqual({
    sinceDay: "2026-08-17",
    untilDay: "2026-12-21",
    timeZone: ZONE,
  });
});
