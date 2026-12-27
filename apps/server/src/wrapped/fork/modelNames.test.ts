import { expect, it } from "@effect/vitest";

import { forkWrappedNames, makeModelResolver } from "./modelNames.ts";

it("names what a router or gateway calls a public model, and nothing else", () => {
  const resolve = makeModelResolver(new Map(), []);
  expect(
    [
      "auto/opus-5-5",
      "auto/gpt-6.3-astra",
      "cortex/claude-opus-5-5",
      "cortex-responses/openai-gpt-6-astra",
      "auto/no-such-model",
      "auto/secret-opus-5-5",
    ].map((id) => resolve(id, "pi")?.name ?? null),
  ).toEqual(["Opus 5.5", "GPT-6.3 Astra", "Opus 5.5", "GPT-6 Astra", null, null]);
  // Turns are priced with upstream's own names, as they were for everyone in the ranking.
  expect(resolve.listed("auto/opus-5-5", "pi")).toBeNull();
  expect(forkWrappedNames(resolve).names["claude-opus-5-5"]).toBe("Opus 5.5");
});
