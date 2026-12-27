import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { USAGE_CONTRACT_VERSION, type UsageSummary } from "@t3tools/contracts/usage";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { createWrappedViewAtom, type WrappedAtomOptions } from "../state/wrapped.ts";

const ID = EnvironmentId.make("work");

const HISTORY: WrappedHistory = {
  threads: ["thread"],
  models: [],
  prompts: Array.from({ length: 25 }, (_, index) => ({
    t: 0,
    at: Date.parse("2026-11-06T16:00:00Z") + index * 60_000,
    f: "pi" as const,
  })),
  settled: [],
  turns: [],
  tasks: [],
  spend: { since: 0, items: [], byDay: [] },
  namesRetired: 1,
};
const CURRENT: WrappedHistory = {
  ...HISTORY,
  names: { "claude-opus-5-5": "Opus 5.5" },
  priced: [],
};

const USAGE = {
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-12-27T00:00:00.000Z",
  sources: [
    {
      fingerprint: { hostId: "work", provider: "pi", resolvedHomePath: "/pi", volumeId: "1" },
      status: "ok",
      distinctSessions: 1,
    },
  ],
  buckets: [
    {
      day: "2026-11-06",
      provider: "pi",
      model: "anthropic/claude-opus-5-5",
      sourcePath: "/pi",
      costUsd: 900,
      t3CostUsd: 900,
    },
  ],
} as unknown as UsageSummary;

function view(phase: string, history: AsyncResult.AsyncResult<WrappedHistory, unknown>) {
  const presentation = {
    entry: { target: { label: "Work" } },
    connection: { phase },
    serverConfig: null,
  };
  const options = {
    presentationsAtom: Atom.make(new Map([[ID, presentation]])),
    sessionStateAtom: () =>
      Atom.make(
        AsyncResult.success({
          authenticated: true,
          scopes: ["diagnostics:read", "orchestration:read"],
        }),
      ),
    server: {
      configValueAtom: () => Atom.make(null),
      usageSummary: () => Atom.make(AsyncResult.success(USAGE)),
      wrappedHistory: () => Atom.make(history),
    },
  } as unknown as WrappedAtomOptions;
  const registry = AtomRegistry.make();
  const { environments, report } = registry.get(createWrappedViewAtom(options)("America/Chicago"));
  registry.dispose();
  return {
    status: environments[0]?.status,
    prompts: report?.prompts,
    usd: report?.spend?.totalUsd,
  };
}

describe("Wrapped's view", () => {
  it.each([
    ["offline", AsyncResult.success(HISTORY), "offline"],
    ["offline", AsyncResult.success({ ...HISTORY, fromThreads: 1 as const }), "offline"],
    ["connected", AsyncResult.success({ ...HISTORY, fromThreads: 1 as const }), "outdated"],
    ["connected", AsyncResult.success(HISTORY, { waiting: true }), "loading"],
    [
      "connected",
      AsyncResult.failure<WrappedHistory, unknown>(Cause.fail("timed out"), {
        previousSuccess: Option.some(AsyncResult.success(HISTORY)),
      }),
      "failed",
    ],
  ] as const)("never shows a year saved before our fixes: %s", (phase, saved, status) => {
    expect(view(phase, saved)).toEqual({ status, prompts: undefined, usd: undefined });
  });

  it("asks for the usage history when no turn has a stored cost", () => {
    expect(view("connected", AsyncResult.success(CURRENT))).toEqual({
      status: "ready",
      prompts: 25,
      usd: 900,
    });
  });
});
