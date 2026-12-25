import { call, checkCount, checkTime } from "../call.ts";
import { Failure } from "../failure.ts";

/** Where tries are counted, such as a table that every process of the service shares. */
export interface Counts {
  /**
   * Adds one try under this name and answers the count with it, in one step that no other can come between.
   *
   * The first try of a name, or the first after `until`, starts the count at 1 and lets it end after `per` milliseconds.
   */
  add(name: string, per: number, signal: AbortSignal): Promise<{ count: number; until: number }>;
}

export interface TriesOptions {
  /** How many tries are allowed. */
  most: number;
  /** In how much time, in milliseconds, from the first one on. */
  per: number;
  /** Where they are counted. */
  counts: Counts;
  /** How long counting may take, in milliseconds. */
  within: number;
  /** What happens when the count cannot be read. A login refuses, because an outage would open it for guessing. */
  whenAway: "admit" | "refuse";
}

/**
 * Limits how often something is tried under one name, such as an account or an address.
 *
 * ```ts
 * const logins = new Tries({ most: 5, per: 60_000, counts: memoryCounts(10_000), within: 1000, whenAway: "refuse" });
 * await logins.count(account);
 * const isRight = await checkPassword(account, password);
 * ```
 */
export class Tries {
  readonly #options: TriesOptions;

  constructor(options: TriesOptions) {
    checkCount("most", options.most);
    checkCount("per", options.per);
    checkTime("within", options.within);
    this.#options = options;
  }

  /** Counts one try, and fails when it is one too many. Call it before the try is judged. */
  async count(name: string): Promise<void> {
    const { most, per, counts, within, whenAway } = this.#options;
    let answer: { count: number; until: number };
    try {
      answer = await call("the count", { within }, ({ signal }) => counts.add(name, per, signal));
    } catch (error) {
      if (whenAway === "admit") return;
      throw error;
    }
    if (answer.count <= most) return;
    const retryAfter = Math.max(1, answer.until - Date.now());
    throw new Failure("unavailable", "too many tries", { about: "busy", retryAfter });
  }
}

/** Counts in the memory of this process, for a service that is one process. It has room for this many names, and cannot count more until some are over. */
export function memoryCounts(room: number): Counts {
  checkCount("room", room);
  const held = new Map<string, { count: number; until: number }>();
  return {
    add: async (name, per) => {
      const now = Date.now();
      let one = held.get(name);
      if (!one || one.until <= now) {
        makeRoom(held, room, now, name);
        one = { count: 0, until: now + per };
      }
      const next = { ...one, count: one.count + 1 };
      held.set(name, next);
      return next;
    },
  };
}

/** Whoever asks chooses the names, so they do not fill the memory with long ones. */
const LONGEST_NAME = 1024;

/** Lets go of what is over, for one more name. It never lets go of anything else, because whoever floods the memory would get rid of their own entry. */
export function makeRoom(
  held: Map<string, { until: number }>,
  room: number,
  now: number,
  name: string,
): void {
  if (name.length > LONGEST_NAME) {
    throw new Failure("refused", `the name is longer than ${LONGEST_NAME} characters`);
  }
  if (held.size < room) return;
  for (const [one, { until }] of held) if (until <= now) held.delete(one);
  if (held.size >= room) throw new Failure("unavailable", `there is no room for more than ${room} names`);
}
