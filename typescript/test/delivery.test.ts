import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { deliver, Failure, type Kind, openOutbox, periods, type Slot } from "../src/index.ts";
import { fileSlot } from "../src/node/index.ts";
import { cases, type ExpectedFailure, expectFailure, only, onVirtualClock, outcome } from "./standard.ts";

interface Step {
  after?: number;
  arrives?: boolean;
  unavailable?: string;
  refused?: string;
  retryAfter?: number;
  hang?: boolean;
  dies?: boolean;
}

interface OutboxCase {
  stored: {
    id: string;
    since?: number;
    at?: number;
    tries?: number;
    failure?: { kind: Kind; reason: string };
  }[];
  room: number;
  within: number;
  lasts: number;
  peer: Record<string, Step[]>;
  do: { at: number; add?: string; pass?: boolean; once?: boolean; again?: string; remove?: string }[];
  expect: {
    sent: string[];
    waiting: { id: string; tries: number; due: [number, number] }[];
    lost: { id: string; kind: Kind }[];
    next?: [number, number] | null;
    failure?: ExpectedFailure;
  };
}

function memory(text: string | null = null): Slot & { text: string | null } {
  return {
    name: "outbox",
    text,
    async read() {
      return this.text;
    },
    async write(next) {
      this.text = next;
    },
    setAside: async () => "aside",
  };
}

const parse = (data: unknown): string => {
  if (typeof data !== "string") throw new TypeError("not a message");
  return data;
};

beforeEach(() => void vi.useFakeTimers({ now: 0 }));
afterEach(() => void vi.useRealTimers());

cases<OutboxCase>(
  "delivery",
  "outbox",
  {
    case: ["stored", "room", "within", "lasts", "peer", "do"],
    expect: ["sent", "waiting", "lost", "next", "failure"],
  },
  async ({ stored, room, within, lasts, peer, do: actions, expect: expected }) => {
    const items = stored.map((one) => {
      only(one, ["id", "since", "at", "tries", "failure"]);
      const { id, since = 0, at = 0, tries = 0, failure } = one;
      const lost = failure !== undefined;
      return {
        id,
        value: id,
        since,
        at,
        tries,
        failure: failure ? { peer: "peer", attempts: 1, ...failure } : null,
        lost,
      };
    });
    const slot = memory(items.length > 0 ? JSON.stringify({ version: 1, data: { items } }) : null);
    // Opened again for each step, as after a restart.
    const open = () => openOutbox(slot, { version: 1, parse, room });
    const sent: string[] = [];
    const tried: Record<string, number> = {};
    let next: number | undefined;
    let failure: unknown;
    const pass = async (outbox: Awaited<ReturnType<typeof open>>) => {
      let die = () => {};
      const died = new Promise<undefined>((resolve) => (die = () => resolve(undefined)));
      const passing = deliver(outbox, { peer: "peer", within, lasts }, async (value, { id }) => {
        expect(value).toBe(id);
        sent.push(id);
        const steps = peer[id]!;
        const number = (tried[id] = (tried[id] ?? 0) + 1);
        const step = steps[number - 1] ?? steps.at(-1)!;
        only(step, ["after", "arrives", "unavailable", "refused", "retryAfter", "hang", "dies"]);
        if (step.dies) die();
        if (step.dies || step.hang) await new Promise(() => {});
        if (step.after) await new Promise((resolve) => setTimeout(resolve, step.after));
        const { retryAfter } = step;
        if (step.unavailable)
          throw new Failure("unavailable", step.unavailable, retryAfter ? { retryAfter } : {});
        if (step.refused) throw new Failure("refused", step.refused);
        expect(step.arrives).toBe(true);
      });
      const result = await Promise.race([passing, died.then(() => "died" as const)]);
      if (result === "died") {
        // Nothing of a program goes on after its end.
        vi.clearAllTimers();
        return;
      }
      next = result;
    };
    for (const action of actions) {
      only(action, ["at", "add", "pass", "once", "again", "remove"]);
      if (action.at > Date.now()) await vi.advanceTimersByTimeAsync(action.at - Date.now());
      const outbox = await open();
      if (action.add) failure = (await outcome(outbox.add(action.add, action.add))).error;
      if (action.again) await outbox.again(action.again);
      if (action.remove) await outbox.remove(action.remove);
      if (action.pass) await onVirtualClock(pass(outbox));
      if (action.once) await onVirtualClock(Promise.all([pass(outbox), pass(outbox)]));
    }
    expectFailure(failure, expected.failure);
    expect(sent).toEqual(expected.sent);
    const left = (await open()).items;
    const waiting = left.filter((one) => !one.lost);
    expect(waiting.map(({ id, tries }) => ({ id, tries }))).toEqual(
      expected.waiting.map(({ id, tries }) => ({ id, tries })),
    );
    for (const [index, { at }] of waiting.entries()) {
      const [least, most] = expected.waiting[index]!.due;
      expect(at).toBeGreaterThanOrEqual(least);
      expect(at).toBeLessThanOrEqual(most + 20);
    }
    expect(left.filter((one) => one.lost).map((one) => ({ id: one.id, kind: one.failure!.kind }))).toEqual(
      expected.lost,
    );
    if (expected.next === null) expect(next).toBeUndefined();
    else if (expected.next) {
      // The virtual clock went on for up to two steps before this was counted.
      expect(next).toBeGreaterThanOrEqual(expected.next[0] - 20);
      expect(next).toBeLessThanOrEqual(expected.next[1]);
    }
  },
);

interface PeriodsCase {
  done: number | null;
  now: number;
  every: number;
  offset: number;
  most: number;
  expect: number[];
}

cases<PeriodsCase>("delivery", "periods", { case: ["done", "now", "every", "offset", "most"] }, (given) => {
  const { done, now, expect: expected, ...options } = given;
  expect(periods(done, now, options)).toEqual(expected);
});

test("a pass that is stopped cuts off its try and begins no other", async () => {
  const outbox = await openOutbox(memory(), { version: 1, parse, room: 10 });
  await outbox.add("a", "a");
  await outbox.add("b", "b");
  const over = new AbortController();
  setTimeout(() => over.abort(), 100);
  const sent: string[] = [];
  const options = { peer: "peer", within: 60_000, lasts: 50, signal: over.signal };
  const passing = deliver(outbox, options, (value, { signal }) => {
    sent.push(value);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  await onVirtualClock(passing);
  expect(sent).toEqual(["a"]);
  expect(outbox.items.map(({ id, tries, lost }) => [id, tries, lost])).toEqual([
    ["a", 1, false],
    ["b", 0, false],
  ]);
});

test("an outbox in a file outlives its program, and its values are brought forward", async () => {
  vi.useRealTimers();
  const folder = mkdtempSync(join(tmpdir(), "foundation-"));
  try {
    const slot = fileSlot(join(folder, "outbox.json"));
    const first = await openOutbox(slot, { version: 1, parse, room: 10 });
    const id = await first.add("hello");
    const steps = { 1: (data: unknown) => ({ text: data }) };
    const second = await openOutbox(slot, {
      version: 2,
      parse: (data) => data as { text: string },
      steps,
      room: 10,
    });
    expect(second.items).toMatchObject([{ id, value: { text: "hello" }, tries: 0 }]);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
