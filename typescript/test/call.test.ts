import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { read } from "../src/call.ts";
import { call, Failure, type Kind, request } from "../src/index.ts";
import { program } from "../src/node/index.ts";
import { CALL_FIELDS, type CallCase, type Expect, perform, runCall } from "./peer.ts";
import { cases, expectFailure, expectTook, onVirtualClock, outcome } from "./standard.ts";

describe("on a virtual clock", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  cases<CallCase>("call", "call", CALL_FIELDS, (given) =>
    runCall(given, (options, peer) =>
      call("peer", options, (attempt) => perform(peer.step(attempt.number), attempt, given.limit, peer)),
    ),
  );

  test("an operation that ignores its signal does not hold up the call", async () => {
    const running = call("peer", { within: 1000 }, () => new Promise(() => {}));
    const { error, took } = await onVirtualClock(outcome(running));
    expectFailure(error, { kind: "timeout" });
    expectTook(took, [1000, 1000]);
  });

  test("an operation that keeps the runtime busy past the deadline is late", async () => {
    const busy = call("counting", { within: 100 }, async () => {
      vi.setSystemTime(Date.now() + 200);
      const now = performance.now();
      vi.spyOn(performance, "now").mockReturnValue(now + 200);
      return "done";
    });
    expect((await outcome(busy)).error).toMatchObject({ kind: "timeout" });
    vi.restoreAllMocks();
  });

  test("an answer that comes after the caller left does not count", async () => {
    const caller = new AbortController();
    const left = call("leaving", { within: 100, signal: caller.signal }, async () => {
      caller.abort();
      return "done";
    });
    expect((await outcome(left)).error).toMatchObject({ kind: "cancelled" });
  });

  test("a mistake in the program is broken, keeps its cause, and is not tried again", async () => {
    const mistake = new TypeError("x is not a function");
    const running = call("peer", { within: 1000, attempts: 5 }, () => Promise.reject(mistake));
    const { error } = await onVirtualClock(outcome(running));
    expect(error).toMatchObject({ kind: "broken", attempts: 1, cause: mistake });
  });

  test.each([
    ["AbortError", "cancelled"],
    ["TimeoutError", "timeout"],
    ["SyntaxError", "broken"],
  ])("a %s from inside the operation is %s", async (name, kind) => {
    const running = call("peer", { within: 1000 }, () => Promise.reject(new DOMException("it ended", name)));
    expectFailure((await onVirtualClock(outcome(running))).error, { kind: kind as Kind, reason: "it ended" });
  });

  test("what an attempt started ends with it, and with the call", async () => {
    const signals: AbortSignal[] = [];
    const states: boolean[][] = [];
    const running = call("peer", { within: 1000, attempts: 2 }, async ({ signal, number }) => {
      signals.push(signal);
      states.push(signals.map((one) => one.aborted));
      if (number === 1) throw new Failure("unavailable", "starting");
    });
    await onVirtualClock(running);
    expect(states).toEqual([[false], [true, false]]);
    expect(signals.map((one) => one.aborted)).toEqual([true, true]);
  });

  test("a wait that a call further in was given is respected further out", async () => {
    const starts: number[] = [];
    const inner = async () => {
      starts.push(performance.now());
      throw new Failure("unavailable", "busy", { retryAfter: 1000 });
    };
    const outer = call("outer", { within: 10_000, attempts: 2 }, () => call("inner", { within: 100 }, inner));
    const { error } = await onVirtualClock(outcome(outer));
    expect(error).toMatchObject({ peer: "inner", retryAfter: 1000 });
    expectTook(starts[1]! - starts[0]!, [1000, 1000]);
  });

  test.each([
    ["attempts", { within: 1000, attempts: Number.NaN }],
    ["attempts", { within: 1000, attempts: 0 }],
  ])("%s that are not a number are a mistake in the program", async (_, options) => {
    await expect(call("peer", options, async () => 1)).rejects.toThrow(RangeError);
  });

  test.each([Number.NaN, Infinity, -1, 2 ** 31])(
    "a deadline of %s is a mistake in the program",
    async (within) => {
      await expect(call("peer", { within }, async () => 1)).rejects.toThrow(RangeError);
    },
  );
});

interface ProgramCase {
  within: number;
  limit?: number;
  script?: string;
  expect: Expect;
}

let marks = 0;

cases<ProgramCase>(
  "call",
  "program",
  { case: ["within", "limit", "script"], expect: ["answer", "failure", "took", "leavesNothing"] },
  async ({ within, limit = 64 * 1024, script, expect: expected }) => {
    const mark = `foundation-ts-${process.pid}-${marks++}`;
    const running =
      script === undefined
        ? program("a-program-that-does-not-exist", [], { within, limit })
        : program("sh", ["-c", script, mark], { within, limit });
    const { value, error, took } = await outcome(running);
    const text = await outcome((async () => value?.text())());
    expect(text.value).toBe(expected.answer);
    expectFailure(error ?? text.error, expected.failure);
    expectTook(took, expected.took);
    if (expected.leavesNothing) await vi.waitFor(() => expectNothingLeft(mark), 5000);
  },
);

async function expectNothingLeft(mark: string): Promise<void> {
  const search = program("pgrep", ["-f", mark], { within: 5000, limit: 1024 });
  // Its way to say that nothing was found. Anything else means that nobody looked.
  await expect(search).rejects.toMatchObject({ reason: "it ended with status 1" });
}

describe("request", () => {
  let server: Server;
  let url: string;
  let requests: string[] = [];
  let closed: string[] = [];

  beforeAll(async () => {
    server = createServer(async (incoming, response) => {
      const path = incoming.url!;
      requests.push(path);
      response.on("close", () => closed.push(path));
      if (path === "/hello") response.end("hello");
      if (path === "/wordy") response.writeHead(400).end(`no such field${" ".repeat(100_000)}`);
      if (path === "/cut") response.writeHead(503).write("restarting", () => response.destroy());
      if (path === "/hanging") response.writeHead(403).write("not yours");
      if (path === "/json") response.end('{"name":"a"}');
      if (path === "/missing") response.writeHead(404).end('{"error":"no such user"}');
      if (path === "/busy") response.writeHead(503, { "retry-after": "60" }).end("restarting");
      if (path === "/starting") {
        const ready = requests.filter((seen) => seen === path).length > 2;
        response.writeHead(ready ? 200 : 503).end(ready ? "ready" : "starting");
      }
      if (path === "/refusing") response.statusCode = 400;
      if (path === "/dripping" || path === "/endless" || path === "/refusing") {
        const size = path === "/dripping" ? 1 : 10_000;
        while (!response.destroyed) {
          response.write("x".repeat(size));
          await delay(20);
        }
      }
    });
    await new Promise<void>((resolve) => void server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    requests = [];
    closed = [];
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const options = { within: 5000, limit: 1000 };

  test("an answer has its status and body", async () => {
    const answer = await request(`${url}/hello`, options);
    expect([answer.status, answer.text()]).toEqual([200, "hello"]);
    expect((await request(`${url}/json`, options)).json()).toEqual({ name: "a" });
  });

  test("an answer that is not JSON is broken", async () => {
    const answer = await request(`${url}/hello`, options);
    expect(() => answer.json()).toThrow(expect.objectContaining({ kind: "broken", peer: new URL(url).host }));
  });

  test("a refusal keeps the body as its reason", async () => {
    const { error } = await outcome(request(`${url}/missing`, { ...options, attempts: 3 }));
    expectFailure(error, { kind: "refused", reason: '404 Not Found: {"error":"no such user"}' });
    expect(requests).toHaveLength(1);
  });

  test("an accepted status is an answer", async () => {
    const answer = await request(`${url}/missing`, { ...options, accept: [404] });
    expect(answer.status).toBe(404);
  });

  test("a server that starts is tried again", async () => {
    const answer = await request(`${url}/starting`, { ...options, attempts: 5 });
    expect(answer.text()).toBe("ready");
    expect(requests).toHaveLength(3);
  });

  test("a wait past the deadline ends the call at once", async () => {
    const { error, took } = await outcome(request(`${url}/busy`, { ...options, attempts: 5 }));
    expect(requests).toHaveLength(1);
    expectFailure(error, { kind: "unavailable", reason: "restarting" });
    expect(took).toBeLessThan(1000);
  });

  test("a body that drips fails at the deadline and hangs up", async () => {
    const { error, took } = await outcome(request(`${url}/dripping`, { within: 300, limit: 1000 }));
    expectFailure(error, { kind: "timeout" });
    // Node counts from the start of its turn, so on a busy machine a timer comes a little early.
    expect(took).toBeGreaterThan(200);
    expect(took).toBeLessThan(5000);
    await vi.waitFor(() => expect(closed).toContain("/dripping"));
  });

  test("a body without end stops at the limit and hangs up", async () => {
    const { error } = await outcome(request(`${url}/endless`, options));
    expectFailure(error, { kind: "too_large" });
    await vi.waitFor(() => expect(closed).toContain("/endless"));
  });

  test.each([
    ["wordy", "refused", "400 Bad Request: no such field"],
    ["cut", "unavailable", "503 Service Unavailable: restarting"],
    ["hanging", "refused", "403 Forbidden: not yours"],
  ])("a refusal whose body is %s keeps its status and its words", async (path, kind, reason) => {
    const { error } = await outcome(request(`${url}/${path}`, { within: 1000, limit: 1000 }));
    expectFailure(error, { kind: kind as Kind, reason });
  });

  test("a refusal that never stops talking is cut off", async () => {
    const { error, took } = await outcome(request(`${url}/refusing`, options));
    expectFailure(error, { kind: "refused", reason: "400 Bad Request: xxx" });
    expect(took).toBeLessThan(500);
    await vi.waitFor(() => expect(closed).toContain("/refusing"));
  });

  test("a server that never answers is hung up on at the deadline", async () => {
    const { error } = await outcome(request(`${url}/silent`, { within: 200, limit: 1000 }));
    expectFailure(error, { kind: "timeout" });
    await vi.waitFor(() => expect(closed).toContain("/silent"));
  });

  test("a mistake in the request is broken and not tried again", async () => {
    let sent = 0;
    const send = async () => {
      sent++;
      throw new TypeError("x is not a function");
    };
    const header = request(url, { ...options, attempts: 4, headers: { "not a name": "x" } });
    expectFailure((await outcome(header)).error, { kind: "broken" });
    expectFailure((await outcome(request(url, { ...options, attempts: 4, fetch: send }))).error, {
      kind: "broken",
    });
    expect([requests.length, sent]).toEqual([0, 1]);
  });

  test("reading ends at the deadline even when the sender ignores it", async () => {
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: async (sender) => {
        await delay(20);
        if (!cancelled) sender.enqueue(new Uint8Array(1).fill(sent++));
      },
      cancel: () => void (cancelled = true),
    });
    const send = async () => new Response(stream);
    const { error } = await outcome(request(url, { within: 200, limit: 1000, fetch: send }));
    expectFailure(error, { kind: "timeout" });
    await vi.waitFor(() => expect(cancelled).toBe(true));
    const before = sent;
    await delay(100);
    expect(sent).toBe(before);
  });

  test("a sender that uses the same memory again does not change what was read", async () => {
    async function* sender(memory: Uint8Array) {
      for (const byte of [1, 2, 3]) {
        memory[0] = byte;
        yield memory;
      }
    }
    for (const memory of [new Uint8Array(1), Buffer.alloc(1)]) {
      expect([...(await read(sender(memory), 10, new AbortController().signal))]).toEqual([1, 2, 3]);
    }
  });

  test("reading ends with its signal when the next piece never comes, and tells the sender", async () => {
    const told = vi.fn(async () => ({ done: true as const, value: undefined }));
    const sender = {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}), return: told }),
    };
    const over = new AbortController();
    const reading = read(sender, 10, over.signal);
    over.abort(new Error("enough"));
    await expect(reading).rejects.toThrow("enough");
    expect(told).toHaveBeenCalledOnce();
  });

  test("a stream of Node that says nothing is closed at the deadline", async () => {
    const silent = new PassThrough();
    const reading = call("pipe", { within: 50 }, ({ signal }) => read(silent, 10, signal));
    expect((await outcome(reading)).error).toMatchObject({ kind: "timeout" });
    expect(silent.destroyed).toBe(true);
  });

  test("a sender that came to its end is not told to stop", async () => {
    const told = vi.fn(() => {
      throw new Error("it is over already");
    });
    const next = async () => ({ done: true as const, value: undefined });
    const sender = { [Symbol.asyncIterator]: () => ({ next, return: told }) };
    expect(await read(sender, 10, new AbortController().signal)).toHaveLength(0);
    expect(told).not.toHaveBeenCalled();
  });

  test("a browser that cannot go through a stream with `for await` reads it too", async () => {
    const stream = ReadableStream.prototype as { [Symbol.asyncIterator]?: unknown };
    const own = Object.getOwnPropertyDescriptor(stream, Symbol.asyncIterator)!;
    delete stream[Symbol.asyncIterator];
    try {
      expect((await request(`${url}/hello`, options)).text()).toBe("hello");
    } finally {
      Object.defineProperty(stream, Symbol.asyncIterator, own);
    }
  });

  test("a limit that is not a number is a mistake in the program", async () => {
    const running = request(`${url}/hello`, { ...options, limit: Number.NaN });
    await expect(running).rejects.toThrow(RangeError);
  });

  test("a server that is not there is unavailable, and says so", async () => {
    const gone = createServer();
    await new Promise<void>((resolve) => void gone.listen(0, "127.0.0.1", resolve));
    const { port } = gone.address() as AddressInfo;
    await new Promise((resolve) => gone.close(resolve));
    for (const host of ["127.0.0.1", "localhost"]) {
      const { error } = await outcome(request(`http://${host}:${port}/`, options));
      expectFailure(error, { kind: "unavailable", reason: "ECONNREFUSED" });
    }
  });
});

test("an error that holds the status of an answer is a failure of that kind", () => {
  const kinds = [503, 429, 408, 400, 404, 200, 0].map(
    (status) => Failure.from(Object.assign(new Error("no"), { status })).kind,
  );
  expect(kinds).toEqual([
    "unavailable",
    "unavailable",
    "unavailable",
    "refused",
    "refused",
    "broken",
    "broken",
  ]);
});
