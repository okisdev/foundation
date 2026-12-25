import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { Failure, Latest, type View, view } from "../src/index.ts";
import { cases, expectTook, only, onVirtualClock, outcome } from "./standard.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

interface Event {
  load?: number;
  on?: number;
  value?: number;
  failure?: string;
  denied?: string;
  at?: number;
  off?: string;
}

interface ViewCase {
  start: View<number>;
  events: Event[];
  expect: View<number>;
  reasonIncludes?: string;
}

function apply(shown: View<number>, event: Event): View<number> {
  only(event, ["load", "on", "value", "failure", "denied", "at", "off"]);
  if (event.load !== undefined) return view.load(shown, event.load);
  if (event.on !== undefined) return view.on(shown, event.on);
  if (event.value !== undefined) return view.settle(shown, { value: event.value });
  if (event.failure !== undefined)
    return view.settle(shown, { failure: new Failure("unavailable", event.failure) });
  if (event.denied !== undefined)
    return view.settle(shown, { failure: new Failure("refused", event.denied, { about: "denied" }) });
  if (event.at !== undefined) return view.at(shown, event.at);
  return view.off(event.off!);
}

cases<ViewCase>(
  "view",
  "view",
  { case: ["start", "events", "reasonIncludes"] },
  ({ start, events, expect: expected, reasonIncludes }) => {
    const shown = events.reduce(apply, start);
    const reason = reasonIncludes === undefined ? {} : { reason: expect.stringContaining(reasonIncludes) };
    expect(shown).toEqual({ ...expected, ...reason });
  },
);

test("showing a view needs every state", () => {
  const texts = {
    off: () => "off",
    loading: () => "loading",
    ready: ({ value }: { value: number }) => `ready ${value}`,
    stale: ({ value, reason }: { value: number; reason: string }) => `${value}, ${reason}`,
    failed: () => "failed",
  };
  const { off: _, ...missing } = texts;
  expect(view.match<number, string>({ state: "ready", value: 1 }, texts)).toBe("ready 1");
  // @ts-expect-error `off` is missing
  view.match<number, string>({ state: "ready", value: 1 }, missing);
});

interface LatestCase {
  sets: { at: number; value: string }[];
  seen: "nothing" | "a" | "earlier start";
  at: number;
  within: number;
  expect: { value: string; another: boolean; took: [number, number] };
}

cases<LatestCase>(
  "view",
  "latest",
  { case: ["sets", "seen", "at", "within"], expect: ["value", "another", "took"] },
  async ({ sets, seen, at, within, expect: expected }) => {
    const latest = new Latest("a");
    const number = {
      nothing: async () => undefined,
      a: async () => (await latest.after(undefined, { within: 0 })).number,
      "earlier start": async () => (await new Latest("a").after(undefined, { within: 0 })).number,
    }[seen];
    const before = await number();
    for (const change of sets) {
      only(change, ["at", "value"]);
      setTimeout(() => latest.set(change.value), change.at);
    }
    await vi.advanceTimersByTimeAsync(at);
    const { value: answer, took } = await onVirtualClock(outcome(latest.after(before, { within })));
    expect(answer!.value).toBe(expected.value);
    expect(latest.value).toBe(expected.value);
    expect(answer!.number !== before).toBe(expected.another);
    expectTook(took, expected.took);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a follower that has to end does not wait any longer", async () => {
  const latest = new Latest("a");
  const { number } = await latest.after(undefined, { within: 0 });
  const caller = new AbortController();
  setTimeout(() => caller.abort(), 100);
  const { value, took } = await onVirtualClock(
    outcome(latest.after(number, { within: 1000, signal: caller.signal })),
  );
  expect(value).toEqual({ number, value: "a" });
  expectTook(took, [100, 100]);
});

test("a value with one more field is news", async () => {
  const latest = new Latest<object>({ a: 1 });
  const { number } = await latest.after(undefined, { within: 0 });
  latest.set({ a: 1 });
  expect((await onVirtualClock(latest.after(number, { within: 10 }))).number).toBe(number);
  latest.set({ a: 1, b: 2 });
  latest.set({ a: 1 });
  expect((await latest.after(number, { within: 0 })).number).toBe(number + 2);
  const { took } = await onVirtualClock(outcome(latest.after(number + 2, { within: 1000 })));
  expectTook(took, [1000, 1000]);
});

test("what others follow cannot be changed without a word", async () => {
  const list = ["a"];
  const latest = new Latest(list);
  expect(() => list.push("b")).toThrow(TypeError);
  const answer = await latest.after(undefined, { within: 0 });
  latest.set(["b"]);
  for (const one of [answer, await latest.after(answer.number, { within: 0 })]) {
    expect(() => Object.assign(one, { number: 1 })).toThrow(TypeError);
  }
  expect(new Latest(new Uint8Array(1)).value).toHaveLength(1);
});

test("a view of another program is checked before it is shown", async () => {
  const number = (data: unknown) => {
    if (typeof data !== "number") throw new TypeError("it is not a number");
    return data;
  };
  const views: View<number>[] = [
    { state: "off", reason: "a" },
    { state: "loading", until: 5000 },
    { state: "ready", value: 1 },
    { state: "stale", value: 1, reason: "a" },
    { state: "failed", reason: "a" },
  ];
  for (const one of views) {
    expect(view.parse(JSON.parse(JSON.stringify(one)), number)).toEqual(one);
    const sent = JSON.parse(JSON.stringify({ number: 7, value: one }));
    expect(Latest.parse(sent, (data) => view.parse(data, number))).toEqual({ number: 7, value: one });
  }
  const wrong = [
    undefined,
    null,
    {},
    "ready",
    { state: "gone", reason: "a" },
    { state: "off" },
    { state: "loading" },
    { state: "stale", value: 1 },
  ];
  for (const one of wrong) {
    expect(() => view.parse(one, number)).toThrow(expect.objectContaining({ kind: "broken" }));
    expect(() => Latest.parse(one, number)).toThrow(expect.objectContaining({ kind: "broken" }));
  }
  expect(() => view.parse({ state: "ready", value: "1" }, number)).toThrow("it is not a number");
});
