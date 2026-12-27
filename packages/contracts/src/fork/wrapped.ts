/**
 * What our Wrapped adds to a machine's year (QM-625), spread into `WrappedHistory` in
 * `../wrapped.ts`. Fork-owned; fork-infra/README.md, "Patch shape".
 */
import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

/** One turn with a price. `t` and `m` index the history's `threads` and `models`. */
export const WrappedPricedTurn = Schema.Struct({
  t: NonNegativeInt,
  at: NonNegativeInt,
  m: Schema.optionalKey(NonNegativeInt),
  /** The provider that ran it. */
  d: Schema.String,
  usd: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
});
export type WrappedPricedTurn = typeof WrappedPricedTurn.Type;

export const FORK_WRAPPED_HISTORY_FIELDS = {
  /**
   * The public name of every listed model id, so a client can name what the usage history calls
   * by id. A saved year without it is from before our fixes, and is never shown.
   */
  names: Schema.optionalKey(Schema.Record(Schema.String, TrimmedNonEmptyString)),
  /**
   * The turns behind `spend`, with when each ended. Upstream's day sums are per thread and UTC
   * day, which cannot be split by provider or put on the person's own days. These go on past the
   * year's last UTC moment, for people whose last day ends later.
   */
  priced: Schema.optionalKey(Schema.Array(WrappedPricedTurn)),
};
