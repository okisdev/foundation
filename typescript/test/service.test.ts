import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { Failure, type Kind } from "../src/index.ts";
import {
  type Counts,
  memoryCounts,
  memoryNotes,
  once,
  receive,
  receiveJson,
  replyOf,
  responseOf,
  told,
  signatureOf,
  Tries,
  verify,
} from "../src/service/index.ts";
import {
  cases,
  type ExpectedFailure,
  expectFailure,
  expectTook,
  only,
  onVirtualClock,
  outcome,
} from "./standard.ts";

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000_000_000 });
  // The system takes its own time for a digest, and the virtual clock would not wait for it.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, data) => {
    const digest = createHash("sha256")
      .update(data as Uint8Array)
      .digest();
    return new Uint8Array(digest).buffer;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const wait = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time));

interface BodyCase {
  limit: number;
  within: number;
  announced?: number;
  chunks: number;
  size: number;
  every: number;
  expect: { size?: number; failure?: ExpectedFailure; took?: [number, number]; read?: number };
}

cases<BodyCase>(
  "service",
  "body",
  {
    case: ["limit", "within", "announced", "chunks", "size", "every"],
    expect: ["size", "failure", "took", "read"],
  },
  async ({ limit, within, announced, chunks, size, every, expect: expected }) => {
    let sent = 0;
    let isStopped = false;
    const source = {
      async pull(out: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>) {
        if (sent === chunks) return out.close();
        await wait(every);
        if (isStopped) return;
        sent++;
        out.enqueue(new Uint8Array(size));
      },
      cancel: () => void (isStopped = true),
    };
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>(source, { highWaterMark: 0 });
    const headers = new Headers(announced === undefined ? {} : { "content-length": String(announced) });
    const { value, error, took } = await onVirtualClock(
      outcome(receive({ headers, body }, { limit, within })),
    );
    expect(value?.byteLength).toBe(expected.size);
    expectFailure(error, expected.failure);
    if (error) expect(replyOf(error).status).toBe(Failure.from(error).kind === "timeout" ? 408 : 413);
    expectTook(took, expected.took);
    if (expected.read !== undefined) expect(sent).toBeLessThanOrEqual(expected.read);
    if (expected.failure) expect(isStopped).toBe(true);
    // The last piece of a slow sender.
    await vi.advanceTimersByTimeAsync(every);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a body that is not JSON is the mistake of the one who sent it", async () => {
  const asked = (body: string) =>
    receiveJson(new Request("http://service/", { method: "POST", body }), { limit: 100, within: 1000 });
  expect(await onVirtualClock(asked('{"a":1}'))).toEqual({ a: 1 });
  expect(replyOf((await onVirtualClock(outcome(asked("{a")))).error)).toMatchObject({
    status: 400,
    failure: { reason: "the body is not JSON" },
  });
});

interface TriesCase {
  most: number;
  per: number;
  away?: "admit" | "refuse";
  tries: { at: number; count: number; name: string }[];
  expect: { admitted: number; retryAfter?: [number, number] }[];
}

cases<TriesCase>(
  "service",
  "tries",
  { case: ["most", "per", "away", "tries"] },
  async ({ most, per, away, tries, expect: expected }) => {
    const gone: Counts = { add: () => Promise.reject(new Error("no such table")) };
    const counts = away ? gone : memoryCounts(100);
    const limit = new Tries({ most, per, counts, within: 1000, whenAway: away ?? "refuse" });
    const started = Date.now();
    for (const [index, { at, count, name }] of tries.entries()) {
      await vi.advanceTimersByTimeAsync(started + at - Date.now());
      const all = await Promise.all(Array.from({ length: count }, () => outcome(limit.count(name))));
      const refused = all.flatMap(({ error }) => (error ? [Failure.from(error)] : []));
      const { admitted, retryAfter } = expected[index]!;
      expect(count - refused.length).toBe(admitted);
      for (const failure of refused) {
        expect(replyOf(failure).status).toBe(retryAfter ? 429 : 502);
        if (!retryAfter) continue;
        expect(failure.retryAfter).toBeGreaterThanOrEqual(retryAfter[0]);
        expect(failure.retryAfter).toBeLessThanOrEqual(retryAfter[1]);
      }
    }
  },
);

test("a count that never comes back is away", async () => {
  const counts: Counts = { add: () => new Promise(() => {}) };
  const options = { most: 1, per: 1000, counts, within: 500 };
  const refused = outcome(new Tries({ ...options, whenAway: "refuse" }).count("a"));
  expectFailure((await onVirtualClock(refused)).error, { kind: "timeout" });
  await onVirtualClock(new Tries({ ...options, whenAway: "admit" }).count("a"));
});

test("nobody gets rid of a count by filling the memory", async () => {
  const limit = new Tries({ most: 1, per: 60_000, counts: memoryCounts(3), within: 500, whenAway: "refuse" });
  await limit.count("me");
  const others = await Promise.all(["a", "b", "c", "d"].map((name) => outcome(limit.count(name))));
  expect(others.map(({ error }) => error === undefined)).toEqual([true, true, false, false]);
  expect((await outcome(limit.count("me"))).error).toMatchObject({ about: "busy" });
  await vi.advanceTimersByTimeAsync(60_000);
  await limit.count("c");
});

test("a long name does not fill the memory", async () => {
  const limit = new Tries({ most: 1, per: 1000, counts: memoryCounts(3), within: 500, whenAway: "refuse" });
  expect((await outcome(limit.count("x".repeat(2000)))).error).toMatchObject({ kind: "refused" });
});

interface SignatureCase {
  signedAt: number;
  changed?: "body" | "key" | "time";
  signature?: string;
  expect: "admitted" | "refused";
}

cases<SignatureCase>(
  "service",
  "signature",
  { case: ["signedAt", "changed", "signature"] },
  async ({ signedAt, changed, signature, expect: expected }) => {
    const time = String((Date.now() + signedAt) / 1000);
    const body = new TextEncoder().encode('{"a":1}');
    const signed = { key: "secret", time, prefix: (at: string) => `v0:${at}:`, body };
    const right = await signatureOf(signed);
    const arrived = { ...signed };
    if (changed === "body") arrived.body = new TextEncoder().encode('{"a":2}');
    if (changed === "key") arrived.key = "another";
    if (changed === "time") arrived.time = String(Number(time) + 1);
    const base64 = Buffer.from(right, "hex").toString("base64");
    for (const one of signature === undefined ? [right, base64] : [signature]) {
      const { error } = await outcome(verify(arrived, ["0".repeat(64), one]));
      expect(error === undefined ? "admitted" : (error as Failure).kind).toBe(expected);
      if (error) expect(replyOf(error).status).toBe(403);
    }
  },
);

test("a signature that does not cover the time, or has no key, is a mistake in the program", async () => {
  const signed = { key: "secret", time: "1", prefix: () => "v0:", body: new Uint8Array() };
  await expect(signatureOf(signed)).rejects.toThrow(RangeError);
  await expect(signatureOf({ ...signed, prefix: (time) => time, key: "" })).rejects.toThrow(RangeError);
});

interface OnceCase {
  within: number;
  asks: {
    at: number;
    name: string;
    content: string;
    after: number;
    answer?: string;
    failure?: { kind: Kind; reason: string };
    dies?: boolean;
    leaves?: number;
  }[];
  expect: { asks: { answer?: string; failure?: ExpectedFailure }[]; done: number };
}

cases<OnceCase>(
  "service",
  "once",
  { case: ["within", "asks"], expect: ["asks", "done"] },
  async ({ within, asks, expect: expected }) => {
    const notes = memoryNotes(10);
    let done = 0;
    const running = asks.map(async ({ at, name, content, after, answer, failure, dies, leaves, ...rest }) => {
      only(rest, []);
      await wait(at);
      const asker = new AbortController();
      if (leaves !== undefined) setTimeout(() => asker.abort(), leaves);
      const own = { ...notes };
      // Nothing of a program goes on after its end.
      if (dies) own.end = () => new Promise(() => {});
      return outcome(
        once(own, { name, content, within, keeps: 60_000, signal: asker.signal }, async () => {
          done++;
          await wait(after);
          if (dies) await new Promise(() => {});
          if (failure) throw new Failure(failure.kind, failure.reason);
          return answer;
        }),
      );
    });
    for (const [index, one] of running.entries()) {
      const { answer, failure, ...rest } = expected.asks[index]!;
      only(rest, []);
      if (asks[index]!.dies || asks[index]!.leaves !== undefined) continue;
      const { value, error } = await onVirtualClock(one);
      expect(value).toBe(answer);
      expectFailure(error, failure);
    }
    expect(done).toBe(expected.done);
  },
);

test("a repeat is forgotten after the time its service keeps it", async () => {
  const notes = memoryNotes(1);
  let done = 0;
  const ask = (name: string) =>
    once(notes, { name, content: "", within: 1000, keeps: 5000 }, async () => ++done);
  expect([await ask("a"), await ask("a")]).toEqual([1, 1]);
  expect((await outcome(ask("b"))).error).toMatchObject({ kind: "unavailable" });
  await vi.advanceTimersByTimeAsync(5000);
  expect([await ask("b"), await ask("b")]).toEqual([2, 2]);
});

test("work that goes on after its asker left answers the repeat, and is not done beside it", async () => {
  const notes = memoryNotes(10);
  const asker = new AbortController();
  let done = 0;
  let hasBegun = false;
  const options = { name: "a", content: "x", within: 10_000, keeps: 60_000 };
  const work = async () => {
    hasBegun = true;
    await wait(500);
    return ++done;
  };
  const first = outcome(once(notes, { ...options, signal: asker.signal }, work));
  await vi.waitFor(() => expect(hasBegun).toBe(true));
  asker.abort();
  expectFailure((await first).error, { kind: "cancelled" });
  await vi.advanceTimersByTimeAsync(500);
  expect([await once(notes, options, work), done]).toEqual([1, 1]);
});

test("notes that never come back do not hold up the one who asked", async () => {
  const never = () => new Promise<never>(() => {});
  const options = { name: "a", content: "x", within: 100, keeps: 1000 };
  for (const notes of [
    { begin: never, end: async () => {} },
    { begin: async () => undefined, end: never },
  ]) {
    const { error } = await onVirtualClock(outcome(once(notes, options, async () => 1)));
    expectFailure(error, { kind: "timeout", peer: "the notes" });
  }
});

test("an error of the system tells nothing about the service", async () => {
  const { error } = await outcome(readFile("/no/such/folder/key.txt"));
  expect(replyOf(error)).toMatchObject({ status: 500, failure: { kind: "broken", reason: "" } });
  expect(replyOf(Failure.from(error))).toMatchObject({
    status: 500,
    failure: { kind: "broken", reason: "" },
  });
  const denied = Object.assign(new Error("invalid key sk-1"), { status: 401 });
  expect(replyOf(denied)).toMatchObject({ status: 500, failure: { kind: "broken", reason: "" } });
});

interface StatusCase {
  failure: ExpectedFailure & { reason: string; raw?: boolean; retryAfter?: number };
  expect: { status: number; failure: ExpectedFailure; retryAfter?: number };
}

describe("what the one who asked hears", () => {
  cases<StatusCase>(
    "service",
    "status",
    { case: ["failure"], expect: ["status", "failure", "retryAfter"] },
    async ({ failure, expect: expected }) => {
      const { kind, reason, ...details } = failure;
      only(details, ["peer", "about", "code", "with", "raw", "retryAfter"]);
      const error = new Failure(kind, reason, details);
      const heard = { peer: "", attempts: 0, ...expected.failure };
      const { id, ...known } = told(error);
      expect(known).toEqual(heard);
      expect(id !== undefined).toBe(heard.reason === "" && heard.kind !== "cancelled");
      const reply = replyOf(error);
      expect(reply).toEqual({ ...expected, failure: { ...heard, id } });
      const response = responseOf(error);
      expect(response.status).toBe(expected.status);
      expect(await response.json()).toEqual({ failure: JSON.parse(JSON.stringify(reply.failure)) });
      expect(response.headers.get("retry-after")).toBe(
        expected.retryAfter ? String(expected.retryAfter) : null,
      );
    },
  );
});
