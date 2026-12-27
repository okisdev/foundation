import { EventEmitter } from "node:events";

import type { IpcMain, IpcRenderer, Net, PowerMonitor, WebContents, WebFrameMain } from "electron";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { awake, type Caller, network, pageOf, serve, type ServeOptions } from "../src/electron/main.ts";
import { CALL, CANCEL } from "../src/electron/message.ts";
import { bridge } from "../src/electron/preload.ts";
import { type App, connect } from "../src/electron/window.ts";
import { Failure, work } from "../src/index.ts";
import { CALL_FIELDS, type CallCase, perform, runCall } from "./peer.ts";
import { cases, expectFailure, expectTook, onVirtualClock, outcome } from "./standard.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

let frames = 0;
/** The main frame of a page, or one inside it. */
const frameOf = (page: EventEmitter) => ({ page, frameTreeNodeId: ++frames }) as unknown as WebFrameMain;

/** The two ends of Electron's channel, which copies everything that crosses. */
class Channel {
  readonly #main = new EventEmitter();
  /** How often a page said that it does not wait any longer. */
  cancelled = 0;
  readonly #handlers = new Map<string, (...args: unknown[]) => unknown>();
  readonly main = {
    handle: (name: string, handler: (...args: unknown[]) => unknown) => this.#handlers.set(name, handler),
    on: (name: string, listener: (...args: unknown[]) => void) => this.#main.on(name, listener),
  } as unknown as IpcMain;

  invoke(page: EventEmitter, senderFrame: WebFrameMain, ...args: unknown[]): unknown {
    return this.#handlers.get(CALL)!({ sender: page, senderFrame }, ...args);
  }

  send(event: object, id: string): void {
    this.#main.emit(CANCEL, event, id);
  }

  open<C>(page = new EventEmitter(), senderFrame: WebFrameMain | null = frameOf(page)): App<C> {
    const event = { sender: page, senderFrame };
    const renderer = {
      invoke: async (name: string, ...args: unknown[]) =>
        structuredClone(await this.#handlers.get(name)!(event, ...structuredClone(args))),
      send: (name: string, ...args: unknown[]) => void this.#main.emit(name, event, ...structuredClone(args)),
    } as unknown as IpcRenderer;
    return connect<never>(bridge(renderer)) as unknown as App<C>;
  }
}

const everyone: ServeOptions = { from: () => true };
const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

/** The standard does not change because a call crosses from a page to the app. */
cases<CallCase>("call", "call", CALL_FIELDS, (given) =>
  runCall(given, (options, peer) => {
    const channel = new Channel();
    let attempt = 0;
    const run = (_: undefined, caller: Caller) => perform(peer.step(++attempt), caller, given.limit, peer);
    serve<{ peer(): string }>(channel.main, everyone, { peer: { parse: () => undefined, run } });
    return channel.open<{ peer(): string }>()("peer", options);
  }),
);

interface Notes {
  save(note: { text: string }): number;
  hang(): void;
  fail(): void;
}

function notes(options = everyone) {
  const channel = new Channel();
  const signals: AbortSignal[] = [];
  const saved: string[] = [];
  serve<Notes>(channel.main, options, {
    save: {
      parse: (input) => {
        const { text } = input as { text: unknown };
        if (typeof text !== "string") throw new TypeError("text is missing");
        return { text };
      },
      run: ({ text }) => saved.push(text),
    },
    hang: {
      parse: () => undefined,
      run: (_, { signal }) => {
        signals.push(signal);
        return new Promise(() => {});
      },
    },
    fail: {
      parse: () => undefined,
      run: () => Promise.reject(new Failure("unavailable", "busy", { peer: "database", retryAfter: 500 })),
    },
  });
  return { channel, signals, saved };
}

describe("a page that calls the app", () => {
  test("gets an answer to a checked input", async () => {
    const { channel, saved } = notes();
    channel.main.on(CANCEL, () => channel.cancelled++);
    const app = channel.open<Notes>();
    expect(await app("save", { within: 1000, input: { text: "a" } })).toBe(1);
    expect(channel.cancelled).toBe(0);
    const { error } = await outcome(app("save", { within: 1000, input: {} as never }));
    expectFailure(error, { kind: "refused", reason: "text is missing" });
    expect(saved).toEqual(["a"]);
  });

  test("learns which part of the app failed, and how long to wait", async () => {
    const { channel } = notes();
    const { error, took } = await onVirtualClock(
      outcome(channel.open<Notes>()("fail", { within: 5000, attempts: 2 })),
    );
    expect(error).toMatchObject({ kind: "unavailable", peer: "database", reason: "busy", retryAfter: 500 });
    expectTook(took, [500, 510]);
  });

  test("is refused when it is not one of the app's, or already gone", async () => {
    const page = new EventEmitter();
    const { channel, saved } = notes({
      from: (frame) => (frame as unknown as { page: unknown }).page === page,
    });
    const input = { within: 1000, input: { text: "a" } };
    await channel.open<Notes>(page)("save", input);
    for (const app of [channel.open<Notes>(), channel.open<Notes>(page, null)]) {
      expectFailure((await outcome(app("save", input))).error, { kind: "refused", reason: "may not call" });
    }
    expect(saved).toEqual(["a"]);
  });

  test.each(["erase", "constructor", "__proto__"])("cannot call %s, which nobody serves", async (name) => {
    const app = notes().channel.open<Record<string, () => void>>();
    const { error } = await outcome(app(name, { within: 1000 }));
    expectFailure(error, { kind: "refused", reason: `no call named ${name}` });
  });

  test("tells the app how long it still waits", async () => {
    const channel = new Channel();
    const left: number[] = [];
    const run = (_: undefined, { remaining }: Caller) => {
      left.push(remaining());
      throw new Failure("unavailable", "starting", { retryAfter: 400 });
    };
    serve<{ look(): void }>(channel.main, everyone, { look: { parse: () => undefined, run } });
    await onVirtualClock(outcome(channel.open<{ look(): void }>()("look", { within: 1000, attempts: 2 })));
    expect(left[0]).toBe(1000);
    expect(left[1]).toBeLessThanOrEqual(600);
  });

  test("cannot start the same call twice at once", async () => {
    const { channel } = notes();
    const page = new EventEmitter();
    const start = () => channel.invoke(page, frameOf(page), "1", "hang", undefined, Date.now() + 1000);
    const first = start();
    expect(await start()).toMatchObject({
      failure: { kind: "refused", reason: "this call is already running" },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ failure: { kind: "timeout" } });
    const again = start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await again).toMatchObject({ failure: { kind: "timeout" } });
  });

  test("cannot take the deadline away", async () => {
    const { channel, signals } = notes();
    for (const until of [Number.NaN, Infinity, "long", undefined]) {
      const page = new EventEmitter();
      const handled = channel.invoke(page, frameOf(page), "1", "hang", undefined, until);
      expect(await handled).toMatchObject({ failure: { kind: expect.stringMatching(/broken|timeout/) } });
    }
    expect(signals).toEqual([]);
  });

  test("is not answered any more by an app that was busy until after the deadline", async () => {
    const { channel, saved } = notes();
    const page = new EventEmitter();
    const input = { text: "a" };
    const handled = channel.invoke(page, frameOf(page), "1", "save", input, Date.now() - 1);
    expect(await handled).toMatchObject({ failure: { kind: "timeout" } });
    expect(saved).toEqual([]);
  });

  test("is asked by name whether it may", async () => {
    const page = new EventEmitter();
    const frame = frameOf(page);
    const { channel, saved } = notes({ from: (one, name) => one === frame && name !== "save" });
    const app = channel.open<Notes>(page, frame);
    const { error } = await outcome(app("save", { within: 1000, input: { text: "a" } }));
    expectFailure(error, { kind: "refused", reason: "may not call" });
    expectFailure((await outcome(app("fail", { within: 1000 }))).error, { kind: "unavailable" });
    expect(saved).toEqual([]);
  });

  test("shares its window with a frame that ends only its own calls", async () => {
    const { channel, signals } = notes();
    const page = new EventEmitter();
    const [main, inner] = [frameOf(page), frameOf(page)];
    for (const frame of [main, inner])
      void outcome(channel.open<Notes>(page, frame)("hang", { within: 10_000 }));
    await vi.advanceTimersByTimeAsync(10);
    const state = async () => {
      await vi.advanceTimersByTimeAsync(0);
      return signals.map((signal) => signal.aborted);
    };
    void channel.invoke(page, main, "mine", "hang", undefined, Date.now() + 10_000);
    channel.send({ sender: page, senderFrame: inner }, "mine");
    expect(await state()).toEqual([false, false, false]);
    page.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false, frame: inner });
    expect(await state()).toEqual([false, true, false]);
    channel.send({ sender: page, senderFrame: main }, "mine");
    expect(await state()).toEqual([false, true, true]);
  });

  test.each([
    ["is closed", "destroyed", {}],
    ["crashes", "render-process-gone", {}],
    ["is loaded again", "did-start-navigation", { isMainFrame: true, isSameDocument: false }],
  ])("ends its calls when it %s", async (_, event, details) => {
    const { channel, signals } = notes();
    const page = new EventEmitter();
    const other = new EventEmitter();
    for (const one of [page, other]) {
      outcome(channel.open<Notes>(one)("hang", { within: 10_000 })).catch(() => {});
    }
    await vi.advanceTimersByTimeAsync(10);
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    page.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    page.emit(event, details);
    await vi.advanceTimersByTimeAsync(0);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  test("ends only its own calls", async () => {
    const { channel, signals } = notes();
    const caller = new AbortController();
    const running = outcome(channel.open<Notes>()("hang", { within: 10_000, signal: caller.signal }));
    void outcome(channel.open<Notes>()("hang", { within: 10_000 }));
    await vi.advanceTimersByTimeAsync(10);
    caller.abort();
    expectFailure((await running).error, { kind: "cancelled" });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });
});

/** A page with a process of its own that can crash and hang. */
class Page extends EventEmitter {
  loads = 0;
  hangs = false;
  closed = false;
  inspected = false;
  load = async () => {
    this.loads++;
    this.hangs = false;
  };
  isDestroyed = () => this.closed;
  isDevToolsOpened = () => this.inspected;
  navigates = false;
  executeJavaScript = () => {
    if (this.navigates) return Promise.reject(new Error("Render frame was disposed"));
    return this.hangs ? new Promise(() => {}) : Promise.resolve(0);
  };
  forced = 0;
  forcefullyCrashRenderer = () => {
    if (this.closed) throw new TypeError("Object has been destroyed");
    this.forced++;
    setTimeout(() => this.crash("killed"), 10);
  };
  crash = (reason: string) => this.emit("render-process-gone", {}, { reason });
}

describe("the page of a window", () => {
  const keep = (page: Page, load = page.load) =>
    work("test", { quiet: 3000 }, pageOf(page as unknown as WebContents, { load, every: 1000 }));

  test("is loaded once while it is well", async () => {
    const page = new Page();
    const worker = keep(page);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([page.loads, worker.status]).toEqual([1, { state: "running", restarts: 0 }]);
    void worker.stop(0);
  });

  test("is loaded again after it crashes", async () => {
    const page = new Page();
    const worker = keep(page);
    await vi.advanceTimersByTimeAsync(1000);
    page.hangs = true;
    await vi.advanceTimersByTimeAsync(1000);
    page.crash("oom");
    await vi.advanceTimersByTimeAsync(10);
    expect(worker.status).toMatchObject({ state: "waiting", failure: { reason: "the page ended: oom" } });
    await vi.advanceTimersByTimeAsync(1000);
    expect([page.forced, page.loads, worker.status]).toEqual([0, 2, { state: "running", restarts: 1 }]);
    void worker.stop(0);
  });

  test("is ended and loaded again when it hangs", async () => {
    const page = new Page();
    const worker = keep(page);
    await vi.advanceTimersByTimeAsync(1500);
    page.hangs = true;
    await vi.advanceTimersByTimeAsync(6000);
    expect([page.forced, page.loads, worker.status]).toEqual([1, 2, { state: "running", restarts: 1 }]);
    expect(page.listenerCount("render-process-gone")).toBe(1);
    await onVirtualClock(worker.stop(1000));
    expect(page.listenerCount("render-process-gone")).toBe(0);
  });

  test("is not ended when it could not be loaded, or its keeper rested", async () => {
    const page = new Page();
    const load = async () => {
      if (page.loads++ === 0) throw new Error("ERR_CONNECTION_REFUSED");
    };
    const power = new EventEmitter();
    const body = pageOf(page as unknown as WebContents, { load, every: 1000 });
    const worker = work("test", { quiet: 3000, needs: [awake(power as PowerMonitor)] }, body);
    await vi.advanceTimersByTimeAsync(1500);
    expect(worker.status).toEqual({ state: "running", restarts: 1 });
    power.emit("suspend");
    await vi.advanceTimersByTimeAsync(1500);
    power.emit("resume");
    await vi.advanceTimersByTimeAsync(1500);
    expect([page.forced, page.loads, worker.status]).toEqual([0, 3, { state: "running", restarts: 0 }]);
    void worker.stop(0);
  });

  test("is not ended when its keeper rested while it went to another address", async () => {
    const page = new Page();
    const power = new EventEmitter();
    const needs = [awake(power as PowerMonitor)];
    const body = pageOf(page as unknown as WebContents, { load: page.load, every: 1000 });
    const worker = work("test", { quiet: 3000, needs }, body);
    await vi.advanceTimersByTimeAsync(500);
    page.navigates = true;
    await vi.advanceTimersByTimeAsync(1000);
    power.emit("suspend");
    page.navigates = false;
    await vi.advanceTimersByTimeAsync(1500);
    power.emit("resume");
    await vi.advanceTimersByTimeAsync(1500);
    expect([page.forced, page.loads, worker.status.state]).toEqual([0, 2, "running"]);
    void worker.stop(0);
  });

  test("is ended when it hangs after an earlier question got lost", async () => {
    const page = new Page();
    const lost: (() => void)[] = [];
    const answer = page.executeJavaScript;
    const worker = keep(page);
    page.executeJavaScript = () => new Promise((_, reject) => lost.push(() => reject(new Error("disposed"))));
    await vi.advanceTimersByTimeAsync(2500);
    page.executeJavaScript = answer;
    page.hangs = true;
    lost[0]!();
    await vi.advanceTimersByTimeAsync(3000);
    expect([page.forced, page.loads]).toEqual([1, 2]);
    void worker.stop(0);
  });

  test("is not asked without a pause", () => {
    const page = new Page() as unknown as WebContents;
    const load = () => Promise.resolve();
    expect(() => pageOf(page, { load, every: Number.NaN })).toThrow("every");
  });

  test("is ended when it hangs before it is loaded", async () => {
    const page = new Page();
    const load = () => (page.loads++ === 0 ? new Promise<void>(() => {}) : Promise.resolve());
    const worker = keep(page, load);
    await vi.advanceTimersByTimeAsync(6000);
    expect([page.forced, page.loads, worker.status]).toEqual([1, 2, { state: "running", restarts: 1 }]);
    expect(page.listenerCount("render-process-gone")).toBe(1);
    void worker.stop(0);
  });

  test("does not hold up its owner while it loads", async () => {
    const worker = keep(new Page(), () => new Promise(() => {}));
    expect(await onVirtualClock(worker.stop(500))).toBe("itself");
  });

  test("is not loaded any more once its owner stopped the work", async () => {
    const page = new Page();
    page.forcefullyCrashRenderer = () => {};
    const worker = keep(page);
    await vi.advanceTimersByTimeAsync(1500);
    page.hangs = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await onVirtualClock(worker.stop(500))).toBe("itself");
    expect([page.loads, page.listenerCount("render-process-gone")]).toEqual([1, 0]);
  });

  test("is ended again when an earlier load fails while the next one hangs", async () => {
    const page = new Page();
    const fails: (() => void)[] = [];
    const load = () => {
      page.loads++;
      return new Promise<void>((_, reject) => fails.push(() => reject(new Error("ERR_ABORTED"))));
    };
    const worker = keep(page, load);
    await vi.advanceTimersByTimeAsync(4000);
    expect([page.forced, page.loads]).toEqual([1, 2]);
    fails[0]!();
    await vi.advanceTimersByTimeAsync(4000);
    expect([page.forced, page.loads]).toEqual([2, 3]);
    void worker.stop(0);
  });

  test("is left alone when it hangs and is closed", async () => {
    const page = new Page();
    const worker = keep(page);
    await vi.advanceTimersByTimeAsync(1500);
    page.hangs = true;
    worker.subscribe(({ state }) => {
      if (state === "waiting") page.closed = true;
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect([page.forced, worker.status]).toEqual([0, { state: "done" }]);
  });

  test("may stand still in the developer tools", async () => {
    const page = new Page();
    const worker = keep(page);
    Object.assign(page, { hangs: true, inspected: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([page.loads, worker.status]).toEqual([1, { state: "running", restarts: 0 }]);
    void worker.stop(0);
  });

  test("needs nobody any more when it is closed, also while it loads", async () => {
    const page = new Page();
    const worker = keep(page);
    await vi.advanceTimersByTimeAsync(1500);
    page.closed = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(worker.status).toEqual({ state: "done" });

    const closing = new Page();
    const load = async () => {
      closing.closed = true;
      throw new Error("Object has been destroyed");
    };
    const early = keep(closing, load);
    await vi.advanceTimersByTimeAsync(10);
    expect(early.status).toEqual({ state: "done" });
  });
});

describe("work of the app", () => {
  test("rests while the computer sleeps", async () => {
    const power = new EventEmitter();
    let runs = 0;
    const worker = work(
      "test",
      { quiet: 1000, needs: [awake(power as PowerMonitor)] },
      async ({ signal, alive }) => {
        runs++;
        for (; !signal.aborted; alive()) await pause(100);
      },
    );
    power.emit("suspend");
    await vi.advanceTimersByTimeAsync(500);
    expect(worker.status).toMatchObject({
      state: "resting",
      failure: { reason: "the computer sleeps" },
    });
    power.emit("resume");
    await vi.advanceTimersByTimeAsync(500);
    expect([runs, worker.status]).toEqual([2, { state: "running", restarts: 0 }]);
    void worker.stop(0);
  });

  test("rests without a network, and is not told when it is back but looks", async () => {
    let online = true;
    const needs = [network({ isOnline: () => online } as unknown as Net)];
    let runs = 0;
    const worker = work("test", { quiet: 1000, needs }, async ({ signal, alive }) => {
      runs++;
      for (; !signal.aborted; alive()) await pause(100);
    });
    await vi.advanceTimersByTimeAsync(5000);
    online = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(worker.status).toMatchObject({ state: "resting", failure: { code: "no_network" } });
    online = true;
    await vi.advanceTimersByTimeAsync(2100);
    expect([runs, worker.status]).toEqual([2, { state: "running", restarts: 0 }]);
    await onVirtualClock(worker.stop(1000));
    expect(vi.getTimerCount()).toBe(0);
  });
});
