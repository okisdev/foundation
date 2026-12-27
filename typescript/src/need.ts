import { dataOf, Failure, type FailureData } from "./failure.ts";

/** Something outside that work cannot do without, such as a network. */
export interface Need {
  /** What a person hears while it is missing, or nothing while it is there. */
  missing(): FailureData | undefined;
  /** Calls the listener whenever that may have changed, until the returned function is called. */
  subscribe(listener: () => void): () => void;
}

/**
 * A need made of two things most platforms offer: a look at how it is, and a way to hear that it changed.
 *
 * ```ts
 * const syncing = need(new Failure("unavailable", "sync is off", told.sync_off()), () => settings.value.sync, (listener) => settings.subscribe(listener));
 * ```
 */
export function need(failure: FailureData, isThere: () => boolean, subscribe: Need["subscribe"]): Need {
  const missing = dataOf(failure);
  return { missing: () => (isThere() ? undefined : missing), subscribe };
}

/** The failure of the first thing that is missing. One that cannot say whether it is there counts as missing. */
export function missingOf(needs: readonly Need[]): FailureData | undefined {
  for (const one of needs) {
    try {
      const failure = one.missing();
      if (failure !== undefined) return dataOf(failure);
    } catch (error) {
      return Failure.from(error).toJSON();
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

/** Codes of the standard, for what every platform can miss. */
export const NO_NETWORK: Failure = new Failure("unavailable", "no network", { code: "no_network" });

export function inBackground(reason: string): Failure {
  return new Failure("unavailable", reason, { code: "in_background" });
}
