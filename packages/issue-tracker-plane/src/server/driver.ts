import * as Effect from "effect/Effect";

import * as PlaneApi from "./PlaneApi.ts";
import * as PlaneIssueTracker from "./PlaneIssueTracker.ts";

/**
 * Plane over its own REST client. Needs the platform HttpClient, and the server's
 * `IssueTrackerHost` for the site, workspace and API key saved in Settings.
 */
export const make = PlaneIssueTracker.make.pipe(
  Effect.provideServiceEffect(PlaneApi.PlaneApi, PlaneApi.make),
);
