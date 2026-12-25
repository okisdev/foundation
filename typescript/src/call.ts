import { backoff } from "./backoff.ts";
import { Failure } from "./failure.ts";

const LONGEST_WAIT = 5000;
const LONGEST_TIMER = 2 ** 31 - 1;
/** A peer that names a longer wait than a day is broken. */
const LONGEST_NAMED_WAIT = 86_400_000;

export interface CallOptions {
  /** The deadline for the whole call, in milliseconds: every attempt, and the answer to its last byte. */
  within: number;
  /** Says that the call is safe to try this many times in all. Only a failure that can pass is tried again. */
  attempts?: number;
  /** Shares the waits that the peer names with every other call that has the same one. */
  pace?: Pace | undefined;
  /** Ends the call when its caller goes away. */
  signal?: AbortSignal | undefined;
}

/**
 * The waits that a peer named, for all calls to it that count as one caller there.
 *
 * A call that begins while one of them lasts waits for its end, or fails at once when its deadline comes first. Two accounts at one service need two of these.
 *
 * ```ts
 * const pace = new Pace();
 * const answer = await request("https://api.example.com/users/1", { within: 5000, limit: 100_000, pace });
 * ```
 */
export class Pace {
  #until = 0;
  #last: Failure | undefined;

  /** The time that is left, and what the peer said. */
  get held(): { wait: number; failure: Failure } | undefined {
    const wait = this.#until - performance.now();
    return this.#last && wait > 0 ? { wait, failure: this.#last } : undefined;
  }

  /** Every call that waits looks again when it wakes up, so a longer wait that comes meanwhile counts too. */
  hold(failure: Failure): void {
    const until = performance.now() + Math.min(failure.retryAfter ?? 0, LONGEST_NAMED_WAIT);
    if (failure.kind !== "unavailable" || until <= this.#until) return;
    this.#until = until;
    this.#last = failure;
  }
}

export interface Attempt {
  /** Which attempt this is, starting at 1. */
  number: number;
  /** Ends when the call does. Hand it to everything the attempt starts, or that goes on without a caller. */
  signal: AbortSignal;
  /** The time left for this attempt and every later one, for a peer that wants to be told. */
  remaining: () => number;
}

/**
 * Makes one call to `peer`, a name a person knows. It answers, or throws a {@link Failure}, by its deadline whatever the operation does.
 *
 * ```ts
 * const user = await call("database", { within: 2000 }, ({ signal }) => client.query(sql, { signal }));
 * ```
 */
export async function call<T>(
  peer: string,
  options: CallOptions,
  operation: (attempt: Attempt) => Promise<T>,
): Promise<T> {
  const { within, attempts = 1, pace, signal } = options;
  checkTime("within", within);
  checkCount("attempts", attempts);
  const deadline = performance.now() + within;
  const remaining = () => Math.max(0, deadline - performance.now());
  const end = new AbortController();
  let number = 1;
  let last: Failure | undefined;

  const expire = () => {
    const before = last ? `, and before that: ${last.reason}` : "";
    end.abort(new Failure("timeout", `no answer within ${within} ms${before}`));
  };
  const leave = () => end.abort(new Failure("cancelled", "the caller went away"));
  const stopTimer = alarm(within, expire);
  if (signal?.aborted) leave();
  signal?.addEventListener("abort", leave, { once: true });
  const ended = new Promise<never>((_, reject) => {
    const fail = () => reject(end.signal.reason);
    if (end.signal.aborted) fail();
    end.signal.addEventListener("abort", fail, { once: true });
  });
  ended.catch(() => {});

  try {
    for (; ; number++) {
      for (let held = pace?.held; held; held = pace?.held) {
        // Not all at the same moment.
        const wait = held.wait + backoff(1, LONGEST_WAIT);
        if (wait >= remaining()) throw held.failure;
        await Promise.race([sleep(wait, end.signal), ended]);
      }
      const over = new AbortController();
      try {
        end.signal.throwIfAborted();
        const attempt = { number, signal: over.signal, remaining };
        const answer = await Promise.race([operation(attempt), ended]);
        // An operation that kept the runtime busy came back before the timer could fire.
        if (performance.now() > deadline) expire();
        end.signal.throwIfAborted();
        return answer;
      } catch (error) {
        if (end.signal.aborted) throw end.signal.reason;
        const failure = Failure.from(error);
        pace?.hold(failure);
        const wait = Math.max(backoff(number, LONGEST_WAIT), failure.retryAfter ?? 0);
        if (failure.kind !== "unavailable" || number >= attempts || wait >= remaining()) throw failure;
        last = failure;
        over.abort();
        await Promise.race([sleep(wait, end.signal), ended]);
        // A busy runtime can wake up late.
        if (remaining() <= 0) throw failure;
      } finally {
        // Nothing the attempt started goes on without a deadline.
        over.abort();
      }
    }
  } catch (error) {
    throw Failure.from(error).by(peer, number);
  } finally {
    stopTimer();
    signal?.removeEventListener("abort", leave);
  }
}

/** Calls `then` after this time, and never before, until the returned function is called. The timers of Node count from the start of its turn, so one that is set late in a long turn fires early. */
export function alarm(time: number, then: () => void): () => void {
  const end = performance.now() + time;
  const look = () => {
    const left = end - performance.now();
    if (left <= 0) then();
    else current = setTimeout(look, left);
  };
  let current = setTimeout(look, time);
  return () => clearTimeout(current);
}

/**
 * Reads an answer to its end, and stops with a failure once it passes `limit` bytes.
 *
 * The signal of the attempt ends the reading, also when whatever sends the answer ignores it.
 */
export async function read(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  checkCount("limit", limit, 0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunksOf(stream, signal)) {
    size += chunk.byteLength;
    if (size > limit) throw new Failure("too_large", `the answer is larger than ${limit} bytes`);
    // Its sender may use the same memory for the next one.
    chunks.push(new Uint8Array(chunk));
  }
  return join(chunks, size);
}

export function join(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const answer = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    answer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return answer;
}

/** The pieces of a stream. Not every browser can go through a stream with `for await`, so this asks its reader. */
export async function* chunksOf(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array, void> {
  if (!("getReader" in stream)) {
    yield* itemsOf(stream, signal);
    return;
  }
  const reader = stream.getReader();
  const cancel = () => void reader.cancel(signal.reason).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      yield value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

/** `for await` would wait for an item that never comes, also after the signal ended. */
async function* itemsOf<T>(items: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T, void> {
  const iterator = items[Symbol.asyncIterator]();
  let giveUp: ((reason: unknown) => void) | undefined;
  const end = () => giveUp?.(signal.reason);
  signal.addEventListener("abort", end, { once: true });
  let finished = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await new Promise<IteratorResult<T>>((resolve, reject) => {
        giveUp = reject;
        iterator.next().then(resolve, reject);
      });
      signal.throwIfAborted();
      finished = next.done === true;
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", end);
    if (!finished) {
      // A stream of Node would first wait for the item that never comes.
      if ("destroy" in items && typeof items.destroy === "function") items.destroy();
      // Not awaited, because it can hang like the item before it.
      void (async () => iterator.return?.())().catch(() => {});
    }
  }
}

/** Waits, and returns early when the signal ends. With `Infinity`, only the signal ends it. */
export function sleep(time: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = time === Infinity ? undefined : setTimeout(finish, time);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** A timer of the platform fires at once when its time is not a number or too long, so such a time is a mistake in the program. */
export function checkTime(name: string, time: number): void {
  if (!(time >= 0 && time <= LONGEST_TIMER)) {
    throw new RangeError(`${name} is ${time}, not a time between 0 and ${LONGEST_TIMER} ms`);
  }
}

/** Not a number compares as neither more nor less, and would pass every limit. */
export function checkCount(name: string, count: number, least = 1): void {
  if (!(count >= least)) throw new RangeError(`${name} is ${count}, not a number from ${least}`);
}
