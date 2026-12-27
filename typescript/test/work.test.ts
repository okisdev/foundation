import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
  Failure,
  type FailureData,
  type LogRecord,
  type Need,
  Queue,
  type Run,
  type Status,
  work,
} from "../src/index.ts";
import {
  cases,
  type ExpectedFailure,
  expectData,
  expectFailure,
  expectTook,
  only,
  onVirtualClock,
  outcome,
} from "./standard.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

interface Step {
  after?: number;
  every?: number;
  fail?: string;
  crash?: string;
  silent?: boolean;
  finish?: boolean;
  ignoresStop?: boolean;
}

interface WorkerCase {
  quiet: number;
  restarts?: number;
  runs: Step[];
  missing?: Missing[];
  frozen?: [number, number];
  stopAt?: number;
  stopWithin?: number;
  releaseAt?: number;
  at: number;
  expect: {
    status?: { state: string; restarts?: number; failure?: ExpectedFailure };
    runs: number;
    ended?: string;
    alive?: boolean;
  };
}

interface Missing {
  from: number;
  to?: number;
  failure: ExpectedFailure & { reason: string };
}

/** Goes missing and comes back when the case says so. */
function needOf(missing: Missing): Need {
  only(missing, ["from", "to", "failure"]);
  const { from, to } = missing;
  const { kind, reason, ...details } = missing.failure;
  const failure = new Failure(kind, reason, details).toJSON();
  const listeners = new Set<() => void>();
  let now = from === 0 ? failure : undefined;
  const turn = (next?: FailureData) => {
    now = next;
    for (const listener of listeners) listener();
  };
  setTimeout(turn, from, failure);
  if (to !== undefined) setTimeout(turn, to);
  return {
    missing: () => now,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const STEP = ["after", "every", "fail", "crash", "silent", "finish", "ignoresStop"];

const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

async function perform(step: Step, { signal, alive }: Run): Promise<void> {
  only(step, STEP);
  const { after = 0, every = 100, fail, crash, silent, finish, ignoresStop } = step;
  const ends = Boolean(fail || crash || silent || finish);
  const asked = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
  // Counted in steps, because a program that stands still does not come closer to its next sign of life.
  for (let ran = 0; !ends || ran < after; ran += 100) {
    if (ran % every === 0) alive();
    const beat = pause(ends ? Math.min(after - ran, 100) : 100);
    await (ignoresStop ? beat : Promise.race([beat, asked]));
    if (signal.aborted && !ignoresStop) return;
  }
  if (silent) await new Promise(() => {});
  if (crash) throw new TypeError(crash);
  if (fail) throw new Failure("unavailable", fail);
}

cases<WorkerCase>(
  "work",
  "worker",
  {
    case: ["quiet", "restarts", "runs", "missing", "frozen", "stopAt", "stopWithin", "releaseAt", "at"],
    expect: ["status", "runs", "ended", "alive"],
  },
  async (given) => {
    const { quiet, restarts, runs, missing = [], frozen, stopAt, stopWithin, releaseAt, at } = given;
    const { expect: expected } = given;
    let started = 0;
    let running = 0;
    const needs = missing.map(needOf);
    const options = { quiet, needs, ...(restarts === undefined ? {} : { restarts }) };
    const worker = work("test", options, async (run) => {
      const step = runs[started++] ?? runs.at(-1)!;
      running++;
      await perform(step, run).finally(() => running--);
    });
    const changes: Status[] = [];
    worker.subscribe((status) => changes.push(status));
    let ended: string | undefined;
    if (stopAt !== undefined) {
      setTimeout(async () => (ended = await worker.stop(stopWithin!)), stopAt);
    }
    if (releaseAt !== undefined) {
      setTimeout(() => void worker[Symbol.asyncDispose](), releaseAt);
    }
    if (frozen) {
      const [from, to] = frozen;
      await vi.advanceTimersByTimeAsync(from);
      const { clock } = setTimeout as unknown as { clock: { jump(time: number): void } };
      clock.jump(to - from);
      await vi.advanceTimersByTimeAsync(at - to);
    } else {
      await vi.advanceTimersByTimeAsync(at);
    }
    const { status } = worker;
    if (expected.status) {
      const { failure, ...rest } = expected.status;
      expect(status).toMatchObject(rest);
      if (failure) expectData((status as { failure: FailureData }).failure, failure);
    }
    expect(changes.at(-1) ?? status).toEqual(status);
    expect(started).toBe(expected.runs);
    expect(ended).toBe(expected.ended);
    if (expected.alive !== undefined) expect(running > 0).toBe(expected.alive);
  },
  // Some last minutes of the virtual clock, with a sign of life every 100 ms.
  60_000,
);

test("a run that ignores the request is left behind and changes nothing afterwards", async () => {
  const changes: Status[] = [];
  let finish = () => {};
  const worker = work("test", { quiet: 1000 }, () => new Promise((resolve) => (finish = resolve)));
  worker.subscribe((status) => changes.push(status));
  const { value, took } = await onVirtualClock(outcome(worker.stop(500)));
  expect(value).toBe("forced");
  expect(worker.status).toEqual({ state: "stopped" });
  expectTook(took, [500, 500]);
  finish();
  await vi.advanceTimersByTimeAsync(5000);
  expect(changes).toEqual([{ state: "stopped" }]);
});

test("a run that went silent has cleaned up before the next one starts", async () => {
  let holding = 0;
  let most = 0;
  const hold = async ({ signal }: Run) => {
    most = Math.max(most, ++holding);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    await pause(500);
    holding--;
  };
  const worker = work("test", { quiet: 1000 }, hold);
  await vi.advanceTimersByTimeAsync(2000);
  expect(worker.status).toEqual({ state: "running", restarts: 1 });
  expect([holding, most]).toEqual([1, 1]);
  const { took } = await onVirtualClock(outcome(worker[Symbol.asyncDispose]()));
  expect(holding).toBe(0);
  expectTook(took, [500, 510]);
});

test("what a run started ends with it", async () => {
  const signals: AbortSignal[] = [];
  const worker = work("test", { quiet: 1000, restarts: 1 }, async ({ signal }) => {
    signals.push(signal);
    throw new Error("no route");
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(worker.status).toMatchObject({ state: "failed" });
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
});

test("a number of restarts that is not one is a mistake in the program", () => {
  expect(() => work("test", { quiet: 1000, restarts: Number.NaN }, async () => {})).toThrow(RangeError);
});

test("a listener that throws ends neither the supervision nor the program, and is reported", async () => {
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  const mistake = new Error("a mistake in the listener");
  const worker = work("test", { quiet: 1000, restarts: 1 }, () => Promise.reject(new Error("no route")));
  worker.subscribe(() => {
    throw mistake;
  });
  worker.subscribe(async () => {
    throw mistake;
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(worker.status).toMatchObject({ state: "failed", restarts: 1, failure: { reason: "no route" } });
  const lines = reported.mock.calls.map(([line]) => JSON.parse(line as string) as LogRecord);
  const mistakes = lines.filter(({ says }) => says === "what follows its status failed");
  expect(mistakes).toHaveLength(6);
  expect(mistakes[0]!.failure).toMatchObject({ kind: "broken", reason: "a mistake in the listener" });
  expect(mistakes[0]!.private!["stack"]).toContain("work.test.ts");
  reported.mockRestore();
});

test("a run that went silent is told through its signal", async () => {
  const signals: AbortSignal[] = [];
  const worker = work("test", { quiet: 1000 }, ({ signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  await vi.advanceTimersByTimeAsync(2200);
  expect(worker.status).toMatchObject({ state: "running", restarts: 1 });
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  void worker.stop(0);
});

test("an item that is in the queue was sent, however late that is noticed", async () => {
  vi.useRealTimers();
  const queue = new Queue<number>("jobs", 1);
  await queue.send(1, { within: 0 });
  const second = queue.send(2, { within: 5 });
  const busy = performance.now() + 20;
  while (performance.now() < busy);
  expect(await queue.take(new AbortController().signal)).toBe(1);
  await second;
  expect(await queue.take(new AbortController().signal)).toBe(2);
});

interface QueueCase {
  capacity: number;
  sends: number;
  within: number;
  takeAt?: number;
  readerGone?: boolean;
  expect: { sent: number; failure?: ExpectedFailure; took?: [number, number] };
}

cases<QueueCase>(
  "work",
  "queue",
  { case: ["capacity", "sends", "within", "takeAt", "readerGone"], expect: ["sent", "failure", "took"] },
  async ({ capacity, sends, within, takeAt, readerGone, expect: expected }) => {
    const queue = new Queue<number>("outgoing", capacity);
    if (readerGone) queue.close();
    if (takeAt !== undefined) setTimeout(() => void queue.take(new AbortController().signal), takeAt);
    let sent = 0;
    const sending = async () => {
      for (; sent < sends; sent++) {
        await queue.send(sent, { within });
      }
    };
    const { error, took } = await onVirtualClock(outcome(sending()));
    expect(sent).toBe(expected.sent);
    expectFailure(error, expected.failure);
    expectTook(took, expected.took);
  },
);

test("a reader gets every item in order and ends when the queue is closed", async () => {
  const queue = new Queue<number | undefined>("outgoing", 2);
  const items = [1, undefined, 3, 4, 5];
  const sending = (async () => {
    for (const item of items) await queue.send(item, { within: 1000 });
    queue.close();
  })();
  const reading = (async () => {
    const seen = [];
    for await (const item of queue.items(new AbortController().signal)) seen.push(item);
    return seen;
  })();
  expect(await onVirtualClock(reading)).toEqual(items);
  await sending;
});

test("a reader that left gets nothing any more", async () => {
  const queue = new Queue<number>("outgoing", 1);
  const leaving = new AbortController();
  const first = queue.take(leaving.signal);
  const second = queue.take(new AbortController().signal);
  leaving.abort();
  await onVirtualClock(queue.send(1, { within: 1000 }));
  expect(await Promise.all([first, second])).toEqual([undefined, 1]);
});

test("senders keep their place in line", async () => {
  const queue = new Queue<string>("outgoing", 1);
  const { signal } = new AbortController();
  const sending = ["a", "b", "c"].map((item) => queue.send(item, { within: 1000 }));
  const taken = [queue.take(signal)];
  sending.push(queue.send("d", { within: 1000 }));
  taken.push(queue.take(signal), queue.take(signal), queue.take(signal));
  expect(await onVirtualClock(Promise.all(taken))).toEqual(["a", "b", "c", "d"]);
  await Promise.all(sending);
});

test("a sender that gave up leaves nothing behind", async () => {
  const queue = new Queue<string>("outgoing", 1);
  const { signal } = new AbortController();
  await queue.send("a", { within: 100 });
  const { error } = await onVirtualClock(outcome(queue.send("b", { within: 100 })));
  expectFailure(error, { kind: "timeout" });
  expect(await queue.take(signal)).toBe("a");
  await queue.send("c", { within: 100 });
  expect(await queue.take(signal)).toBe("c");
});

test.each([0, -1, 1.5, Number.NaN])(
  "a queue with room for %s items is a mistake in the program",
  (capacity) => {
    expect(() => new Queue("outgoing", capacity)).toThrow(RangeError);
  },
);

test("a need that cannot say whether it is there counts as missing", async () => {
  let broken = true;
  const listeners = new Set<() => void>();
  const need: Need = {
    missing: () => {
      if (broken) throw new Error("the radio does not answer");
      return undefined;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const worker = work("test", { quiet: 1000, needs: [need] }, (run) => perform({}, run));
  expect(worker.status).toMatchObject({
    state: "resting",
    failure: { reason: "the radio does not answer" },
  });
  broken = false;
  for (const listener of listeners) listener();
  await vi.advanceTimersByTimeAsync(10);
  expect(worker.status).toEqual({ state: "running", restarts: 0 });
  await onVirtualClock(worker.stop(1000));
  expect(listeners.size).toBe(0);
});

test("a run that has to rest has cleaned up before the next one starts", async () => {
  let holding = 0;
  let most = 0;
  const need = needOf({ from: 1000, to: 1100, failure: { kind: "unavailable", reason: "no network" } });
  const worker = work("test", { quiet: 60_000, needs: [need] }, async ({ signal }) => {
    most = Math.max(most, ++holding);
    await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    await pause(500);
    holding--;
  });
  await vi.advanceTimersByTimeAsync(1200);
  expect(holding).toBe(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect([holding, most, worker.status]).toEqual([1, 1, { state: "running", restarts: 0 }]);
  void worker.stop(0);
});

test("a run that is left behind lets go of what it needs", async () => {
  const need = needOf({ from: 60_000, failure: { kind: "unavailable", reason: "no network" } });
  let listening = 0;
  const watched: Need = {
    missing: () => need.missing(),
    subscribe: (listener) => {
      listening++;
      const unsubscribe = need.subscribe(listener);
      return () => {
        listening--;
        unsubscribe();
      };
    },
  };
  const worker = work("test", { quiet: 1000, needs: [watched] }, () => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(100);
  expect(listening).toBe(1);
  expect(await onVirtualClock(worker.stop(100))).toBe("forced");
  expect([listening, worker.status]).toEqual([0, { state: "stopped" }]);
});

test("a need that cannot be watched is a failure that everyone can see", async () => {
  let listening = 0;
  const good: Need = {
    missing: () => undefined,
    subscribe: () => {
      listening++;
      return () => listening--;
    },
  };
  const bad: Need = {
    missing: () => undefined,
    subscribe: () => {
      throw new TypeError("addListener is not a function");
    },
  };
  const worker = work("test", { quiet: 1000, needs: [good, bad] }, async () => {});
  await vi.advanceTimersByTimeAsync(10);
  expect(worker.status).toMatchObject({
    state: "failed",
    restarts: 0,
    failure: { reason: "addListener is not a function" },
  });
  expect(listening).toBe(0);
  expect(await onVirtualClock(worker.stop(100))).toBe("itself");
});

test("a gap that is over at once ends the wait for the next try too", async () => {
  let there = true;
  const listeners = new Set<() => void>();
  const turn = (now: boolean) => {
    there = now;
    for (const listener of listeners) listener();
  };
  const need: Need = {
    missing: () => (there ? undefined : new Failure("unavailable", "no network").toJSON()),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  let runs = 0;
  const worker = work("test", { quiet: 1000, restarts: 1, needs: [need] }, async (run) => {
    if (++runs < 3) throw new Error("no route to host");
    await perform({}, run);
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(worker.status).toMatchObject({ state: "failed", restarts: 1 });
  turn(false);
  turn(true);
  await vi.advanceTimersByTimeAsync(10);
  expect(worker.status).toEqual({ state: "running", restarts: 0 });
  void worker.stop(0);
});

test("a sender that has to end does not wait for room", async () => {
  const queue = new Queue<string>("changes", 1);
  await queue.send("a", { within: 1000 });
  const caller = new AbortController();
  const sending = outcome(queue.send("b", { within: 60_000, signal: caller.signal }));
  await vi.advanceTimersByTimeAsync(10);
  caller.abort();
  expectFailure((await sending).error, { kind: "cancelled" });
  const { signal } = new AbortController();
  expect(await queue.take(signal)).toBe("a");
  queue.close();
  expect(await queue.take(signal)).toBeUndefined();
});
