import { wordsOf } from "./failure.ts";

/** Something outside that work cannot do without, such as a network. */
export interface Need {
  /** Why it is missing, or nothing while it is there. */
  missing(): string | undefined;
  /** Calls the listener whenever that may have changed, until the returned function is called. */
  subscribe(listener: () => void): () => void;
}

/**
 * A need made of two things most platforms offer: a look at how it is, and a way to hear that it changed.
 *
 * ```ts
 * const syncing = need("sync is turned off", () => settings.value.sync, (listener) => settings.subscribe(listener));
 * ```
 */
export function need(reason: string, isThere: () => boolean, subscribe: Need["subscribe"]): Need {
  return { missing: () => (isThere() ? undefined : reason), subscribe };
}

/** The reason of the first thing that is missing. One that cannot say whether it is there counts as missing. */
export function missingOf(needs: readonly Need[]): string | undefined {
  for (const one of needs) {
    try {
      const reason = one.missing();
      if (reason !== undefined) return reason;
    } catch (error) {
      return wordsOf(error);
    }
  }
  return undefined;
}

/** Calls `then` once `test` holds, now or after one of the needs changed, until the returned function is called. */
export function watch(needs: readonly Need[], test: () => boolean, then: () => void): () => void {
  const look = () => {
    if (test()) then();
  };
  const unsubscribes: (() => void)[] = [];
  const leave = () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  try {
    for (const one of needs) unsubscribes.push(one.subscribe(look));
  } catch (error) {
    leave();
    throw error;
  }
  look();
  return leave;
}
