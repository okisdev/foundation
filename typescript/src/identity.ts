import { Failure, wordsOf } from "./failure.ts";

/** Everything that tells one thing apart from another. */
export interface Identity {
  /** The parts that describe it, such as a port and a model. */
  parts: Readonly<Record<string, string>>;
  /** The part that is unique, such as a serial number, when it has one. An empty one counts as none. */
  unique?: string;
}

/** Whether a thing that is seen now is the one that is remembered. `unsure` is not `same`: ask again. */
export type Match = "same" | "different" | "unsure";

/** Compares what is remembered with what is seen. */
export function compare(remembered: Identity, seen: Identity): Match {
  const names = new Set([...Object.keys(remembered.parts), ...Object.keys(seen.parts)]);
  for (const name of names) {
    if (remembered.parts[name] !== seen.parts[name]) return "different";
  }
  if (!remembered.unique || !seen.unique) return "unsure";
  return remembered.unique === seen.unique ? "same" : "different";
}

/**
 * Admits a caller by the token it brings. `check` answers what the token says, or `null` when it does not count here, as the verifier of `authical/verify` does. `peer` is the provider that issues the tokens.
 *
 * A token that does not count is `refused`. When `check` throws, nobody knows whether the token is good, and the failure is `unavailable`.
 *
 * ```ts
 * const claims = await accept("Example", () => verifier.verifyRequest(request));
 * ```
 */
export async function accept<T>(peer: string, check: () => Promise<T | null>): Promise<T> {
  const claims = await check().catch((error: unknown) => {
    throw new Failure("unavailable", wordsOf(error), { peer, attempts: 1, cause: error });
  });
  if (claims === null) throw new Failure("refused", "the token does not count here", { peer, attempts: 1 });
  return claims;
}
