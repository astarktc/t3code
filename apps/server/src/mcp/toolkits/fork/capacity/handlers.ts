import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as ProviderRegistry from "../../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../../serverSettings.ts";
import { fencingLinkOrigin } from "../../../linkOrigin.ts";
import * as McpToolAccess from "../../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../../threadAccess.ts";
import { projectCapacity } from "./projection.ts";
import { CapacityToolkit } from "./tools.ts";

const linkedRefusal = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Usage capacity is for this environment's own threads, not work a link paired below full access started here.",
});

export const layer = McpToolAccess.toLayer(CapacityToolkit, {
  // Reads only what the registry already holds: a call never probes a provider.
  t3_usage_capacity: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const caller = yield* readCaller();
      if (caller.caller === undefined) return yield* unavailable();
      if (fencingLinkOrigin(caller) !== undefined) return yield* linkedRefusal;
      const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
        Effect.mapError(() => unavailable()),
      );
      const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
      return projectCapacity({
        providers,
        settings,
        projectId: caller.caller.projectId,
        now: yield* Clock.currentTimeMillis,
      });
    }),
  ),
});
