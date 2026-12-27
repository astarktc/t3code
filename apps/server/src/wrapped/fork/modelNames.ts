/**
 * Wrapped's model names with what our router and gateway call them (QM-625): a drop-in for
 * `makeModelResolver` in `../modelNames.ts`. Fork-owned; fork-infra/README.md, "Patch shape".
 */
import { routedModelIds } from "@t3tools/shared/fork/wrapped";

import { BUNDLED_MODEL_MANIFEST } from "../../provider/ModelManifest.ts";
import * as Upstream from "../modelNames.ts";

type Resolver = ReturnType<typeof Upstream.makeModelResolver>;

/** `listed` is upstream's own. It prices turns, so a person's place is counted as everyone's was. */
export const makeModelResolver = (
  ...args: Parameters<typeof Upstream.makeModelResolver>
): Resolver & { readonly listed: Resolver } => {
  const listed = Upstream.makeModelResolver(...args);
  const resolve: Resolver = (id, ranBy) => {
    for (const each of [id, ...routedModelIds(id)]) {
      const model = listed(each);
      if (model) return model;
    }
    return listed(id, ranBy);
  };
  return Object.assign(resolve, { listed });
};

/** Public names by id, for a client to name the models in the usage history. */
export const forkWrappedNames = (resolve: Resolver) => ({
  names: Object.fromEntries(
    Object.values(BUNDLED_MODEL_MANIFEST.providers ?? {})
      .flatMap(({ models }) => models.flatMap(({ slug, aliases = [] }) => [slug, ...aliases]))
      .flatMap((id) => {
        const name = resolve(id)?.name;
        return name === undefined ? [] : [[id, name] as const];
      }),
  ),
});
