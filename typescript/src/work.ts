/// <reference lib="esnext.disposable" preserve="true" />
import { backoff } from "./backoff.ts";
import { type Attempt, type CallOptions, call, checkCount, checkTime, sleep } from "./call.ts";
import { Failure, type FailureData } from "./failure.ts";
import { log, placeOf } from "./log.ts";
import { missingOf, type Need, watch } from "./need.ts";
import { equal } from "./plain.ts";

const RESTARTS = 5;
const LONGEST_WAIT = 30_000;
/** A run that lasted this long makes the next wait a short one. */
const STARTED_WELL = 60_000;
/** A run that lasted this long starts the count again. */
const RECOVERED = 600_000;
/** How long a run that has to end gets to clean up. */
const LAST_STEP = 1000;
/** How often it is looked at within the silence its owner accepts. A look that comes late by more than the time between two means that the whole program stood still. */
const LOOKS = 4;

/** What supervised work is doing. */
export type Status =
  | { state: "running"; restarts: number }
  | { state: "waiting"; restarts: number; failure: FailureData }
  | { state: "failed"; restarts: number; failure: FailureData }
  | { state: "resting"; failure: FailureData }
  | { state: "done" }
  | { state: "stopped" };

export interface WorkOptions {
  /** The longest silence its owner accepts, in milliseconds. */
  quiet: number;
  /** How many restarts in a row are allowed, 5 when left out. `Infinity` fits work that only follows something that can be away for hours, such as a server. */
  restarts?: number;
  /** While one of these is missing, the work rests. When it is back, the work starts at once with a count of zero, also after it was given up. */
  needs?: readonly Need[];
}

/** One run of supervised work. */
export interface Run {
  /** Ends when the run has to: its owner stops it, something it needs is missing, or it was silent for too long. Hand it to everything the run starts. */
  signal: AbortSignal;
  /** Gives a sign of life. Call it where the work moves forward, never on a timer beside it. */
  alive: () => void;
}

/**
 * Starts work, and starts it again when a run throws or goes silent.
 *
 * JavaScript cannot end a function that ignores its signal. Such a run is left behind, and nothing it does afterwards counts. Its name says in the log which work it was. Keep the handle, because work whose handle is lost cannot be stopped.
 *
 * ```ts
 * await using sync = work("sync", { quiet: 60_000 }, async ({ signal, alive }) => {
 *   for await (const change of changes(signal)) {
 *     alive();
 *     await store(change);
 *   }
 * });
 * ```
 */
export function work(name: string, options: WorkOptions, body: (run: Run) => Promise<void>): Worker {
  checkTime("quiet", options.quiet);
  checkCount("restarts", options.restarts ?? RESTARTS, 0);
  return new Worker(name, options, body);
}

/** The handle of supervised work. Disposing of it ends the work and gives it a second to clean up. Where a browser does not know `await using` yet, call `stop`. */
export class Worker implements AsyncDisposable {
  readonly #name: string;
  #status: Status = { state: "running", restarts: 0 };
  readonly #listeners = new Set<(status: Status) => void>();
  readonly #stop = new AbortController();
  readonly #letGo = new AbortController();
  readonly #ended: Promise<void>;

  constructor(name: string, options: WorkOptions, body: (run: Run) => Promise<void>) {
    this.#name = name;
    this.#ended = this.#supervise(options, body);
  }

  /** What it is doing now. */
  get status(): Status {
    return this.#status;
  }

  /** Calls the listener on every change, until the returned function is called. */
  subscribe(listener: (status: Status) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Asks the work to end, waits this long, and then leaves it behind. */
  async stop(within: number): Promise<"itself" | "forced"> {
    checkTime("within", within);
    this.#stop.abort();
    const waited = new AbortController();
    const late = sleep(within, waited.signal).then(() => "forced" as const);
    const how = await Promise.race([this.#ended.then(() => "itself" as const), late]);
    waited.abort();
    if (how === "forced") {
      this.#letGo.abort();
      await this.#ended;
    }
    return how;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.stop(LAST_STEP);
  }

  #change(status: Status, error?: unknown): void {
    if (this.#status.state === "stopped") return;
    this.#status = status;
    this.#record(status, error);
    // Each on its own, so that a listener that throws ends neither the supervision nor the program.
    for (const listener of this.#listeners) {
      void Promise.resolve()
        .then(() => listener(status))
        .catch((mistake: unknown) => {
          const failure = Failure.from(mistake);
          log.error(this.#name, "what follows its status failed", { private: placeOf(mistake), failure });
        });
    }
  }

  #record(status: Status, error: unknown): void {
    if (status.state !== "waiting" && status.state !== "failed") return;
    const { restarts, failure } = status;
    const details = { with: { restarts }, private: placeOf(error), failure };
    if (status.state === "waiting") log.warning(this.#name, "it failed and starts again", details);
    else log.error(this.#name, "it failed too often and was given up", details);
  }

  async #supervise(options: WorkOptions, body: (run: Run) => Promise<void>): Promise<void> {
    const { quiet, restarts: most = RESTARTS, needs = [] } = options;
    const stop = this.#stop.signal;
    let restarts = 0;
    /** Failures in a row that the next wait counts. */
    let failures = 0;
    try {
      for (;;) {
        const failure = missingOf(needs);
        if (failure !== undefined) {
          this.#change({ state: "resting", failure });
          await wait(Infinity, stop, needs, () => !equal(missingOf(needs), failure));
          if (stop.aborted) return this.#change({ state: "stopped" });
          restarts = failures = 0;
          continue;
        }
        this.#change({ state: "running", restarts });
        const end = await oneRun(quiet, stop, this.#letGo.signal, needs, body);
        if (stop.aborted) return this.#change({ state: "stopped" });
        if (end === "done") return this.#change({ state: "done" });
        if (end === "rests") {
          restarts = failures = 0;
          continue;
        }
        if (end.lasted >= STARTED_WELL) failures = 0;
        if (end.lasted >= RECOVERED) restarts = 0;
        const gaveUp = restarts >= most;
        this.#change({ state: gaveUp ? "failed" : "waiting", restarts, failure: end.failure }, end.error);
        if (gaveUp && needs.length === 0) return;
        restarts++;
        failures++;
        const time = gaveUp ? Infinity : backoff(failures, LONGEST_WAIT);
        const missed = await wait(time, stop, needs, () => missingOf(needs) !== undefined);
        if (stop.aborted) return gaveUp ? undefined : this.#change({ state: "stopped" });
        if (missed) restarts = failures = 0;
      }
    } catch (error) {
      // Only a need can throw here, and then nobody would hear when it is back.
      this.#change({ state: "failed", restarts, failure: Failure.from(error).toJSON() }, error);
    }
  }
}

/** Waits for this long, for the signal, or until the needs pass the test, whichever comes first. Returns whether it was the needs. */
async function wait(
  time: number,
  stop: AbortSignal,
  needs: readonly Need[],
  test: () => boolean,
): Promise<boolean> {
  const over = new AbortController();
  const unsubscribe = watch(needs, test, () => over.abort());
  await sleep(time, AbortSignal.any([stop, over.signal]));
  unsubscribe();
  return over.signal.aborted;
}

/** Runs the work once. A failed run lasted up to its last sign of life. `letGo` ends the wait for a run that ignores everything else. */
async function oneRun(
  quiet: number,
  stop: AbortSignal,
  letGo: AbortSignal,
  needs: readonly Need[],
  body: (run: Run) => Promise<void>,
): Promise<"done" | "rests" | { failure: FailureData; error?: unknown; lasted: number }> {
  const over = new AbortController();
  const signal = AbortSignal.any([stop, over.signal]);
  const started = performance.now();
  let seen = started;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  const silence = new Promise<"silent">((resolve) => {
    const pause = quiet / LOOKS;
    let counted = started;
    let due = started + pause;
    const look = () => {
      const now = performance.now();
      if (now - due > pause) counted = now;
      const end = Math.max(seen, counted) + quiet;
      if (now < end) {
        due = Math.min(now + pause, end);
        timer = setTimeout(look, due - now);
      } else if (!signal.aborted) {
        resolve("silent");
      }
    };
    timer = setTimeout(look, pause);
  });
  const alive = () => {
    seen = performance.now();
  };
  try {
    const rests = new Promise<"rests">((resolve) => {
      const missing = () => missingOf(needs) !== undefined;
      unsubscribe = watch(needs, missing, () => resolve("rests"));
    });
    const left = sleep(Infinity, AbortSignal.any([letGo, over.signal])).then(() => "rests" as const);
    const run = (async () => body({ signal, alive }))().then(
      () => "done" as const,
      (error: unknown) => ({ failure: Failure.from(error).toJSON(), error }),
    );
    let first = await Promise.race([run, silence, rests, left]);
    const lasted = seen - started;
    if (first === "silent" || first === "rests") {
      over.abort();
      // Wait for its end, so that the next run does not meet it.
      const waited = new AbortController();
      await Promise.race([run, sleep(LAST_STEP, AbortSignal.any([letGo, waited.signal]))]);
      waited.abort();
      // A gap that came in the meantime counts too.
      first = await Promise.race([rests, Promise.resolve(first)]);
    }
    if (first === "silent") {
      const failure = new Failure("timeout", `no sign of life for ${quiet} ms`).toJSON();
      return { failure, lasted };
    }
    return typeof first === "string" ? first : { ...first, lasted };
  } finally {
    unsubscribe?.();
    clearTimeout(timer);
    // Nothing the run started goes on after it.
    over.abort();
  }
}

/** A queue with room for `capacity` items, named for the failures it gives. */
export class Queue<T> {
  readonly #name: string;
  readonly #capacity: number;
  readonly #items: [T][] = [];
  readonly #senders: { item: T; accept: () => void; refuse: () => void }[] = [];
  readonly #readers: ((next?: [T]) => void)[] = [];
  #closed = false;

  constructor(name: string, capacity: number) {
    if (!(Number.isInteger(capacity) && capacity > 0)) {
      throw new RangeError(`capacity is ${capacity}, not a whole number above 0`);
    }
    this.#name = name;
    this.#capacity = capacity;
  }

  /** Adds an item, and waits for room until the deadline, or until the signal ends. In supervised work, that is the signal of the run. */
  async send(item: T, options: Pick<CallOptions, "within" | "signal">): Promise<void> {
    let placed = false;
    const place = async ({ signal }: Attempt) => {
      await this.#place(item, signal);
      placed = true;
    };
    const { within, signal } = options;
    await call(this.#name, { within, signal }, place).catch((error: unknown) => {
      // It is in the queue, however late the call noticed.
      if (placed) return;
      const failure = Failure.from(error);
      throw failure.kind === "timeout" ? failure.because(`it stayed full, ${failure.reason}`) : failure;
    });
  }

  #place(item: T, signal: AbortSignal): Promise<void> {
    return new Promise((accept, reject) => {
      const refuse = () => reject(new Failure("refused", "nobody reads it any more"));
      const reader = this.#closed ? undefined : this.#readers.shift();
      if (this.#closed) {
        refuse();
      } else if (reader) {
        reader([item]);
        accept();
      } else if (this.#items.length < this.#capacity) {
        this.#items.push([item]);
        accept();
      } else {
        const sender = { item, accept, refuse };
        this.#senders.push(sender);
        signal.addEventListener("abort", () => leave(this.#senders, sender), { once: true });
      }
    });
  }

  /** Takes the next item, or nothing once the queue is closed and empty or the signal ends. */
  async take(signal: AbortSignal): Promise<T | undefined> {
    return (await this.#next(signal))?.[0];
  }

  /** Every item from now on, until the queue is closed and empty or the signal ends. In supervised work, that is the signal of the run. */
  async *items(signal: AbortSignal): AsyncGenerator<T, void> {
    for (;;) {
      const next = await this.#next(signal);
      if (!next) return;
      yield next[0];
    }
  }

  async #next(signal: AbortSignal): Promise<[T] | undefined> {
    if (signal.aborted) return undefined;
    const next = this.#items.shift();
    if (next) {
      const sender = this.#senders.shift();
      if (sender) {
        this.#items.push([sender.item]);
        sender.accept();
      }
      return next;
    }
    if (this.#closed) return undefined;
    return new Promise((resolve) => {
      const reader = (item?: [T]) => {
        signal.removeEventListener("abort", go);
        resolve(item);
      };
      const go = () => {
        leave(this.#readers, reader);
        resolve(undefined);
      };
      this.#readers.push(reader);
      signal.addEventListener("abort", go, { once: true });
    });
  }

  /** Says that nobody sends or reads any more. What is in it can still be taken. */
  close(): void {
    this.#closed = true;
    for (const { refuse } of this.#senders.splice(0)) refuse();
    for (const reader of this.#readers.splice(0)) reader();
  }
}

function leave<T>(line: T[], one: T): void {
  const place = line.indexOf(one);
  if (place >= 0) line.splice(place, 1);
}
