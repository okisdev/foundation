import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { createGunzip } from "node:zlib";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { read } from "../src/call.ts";
import { call, Failure, type Kind, lines as linesOf, Pace, request, requestLines } from "../src/index.ts";
import { download, follow, program, save } from "../src/node/index.ts";
import { CALL_FIELDS, type CallCase, perform, runCall, type Step } from "./peer.ts";
import {
  cases,
  type ExpectedFailure,
  expectFailure,
  expectTook,
  onVirtualClock,
  outcome,
} from "./standard.ts";

describe("on a virtual clock", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  cases<CallCase>("call", "call", CALL_FIELDS, (given) =>
    runCall(given, (options, peer) =>
      call("peer", options, (attempt) => perform(peer.step(attempt.number), attempt, given.limit, peer)),
    ),
  );

  interface PaceCase {
    peer: Step[];
    calls: { at: number; within: number; attempts?: number; alone?: boolean }[];
    expect: {
      calls: { answer?: string; failure?: ExpectedFailure; took: [number, number] }[];
      asked: number;
    };
  }

  cases<PaceCase>(
    "call",
    "pace",
    { case: ["peer", "calls"], expect: ["calls", "asked"] },
    async ({ peer: steps, calls, expect: expected }) => {
      const pace = new Pace();
      let asked = 0;
      const peer = { stopped: false, step: () => steps[asked++] ?? steps.at(-1)! };
      const running = calls.map(async ({ at, within, attempts = 1, alone }) => {
        await new Promise((resolve) => setTimeout(resolve, at));
        const options = { within, attempts, ...(alone ? {} : { pace }) };
        return outcome(call("peer", options, (attempt) => perform(peer.step(), attempt, 0, peer)));
      });
      const outcomes = await onVirtualClock(Promise.all(running));
      for (const [index, { value, error, took }] of outcomes.entries()) {
        const { answer, failure, took: range } = expected.calls[index]!;
        expect(value).toBe(answer);
        expectFailure(error, failure);
        expectTook(took, range);
      }
      expect(asked).toBe(expected.asked);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  interface Sender {
    pieces: { after?: number; text?: string; hex?: string }[];
    ends: "closed" | "cut" | "open";
  }

  /** Something that sends what a case says, and notices when nobody reads any more. */
  function sender({ pieces, ends }: Sender) {
    const state = { stopped: false };
    let next = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: (out) =>
          new Promise((resolve) => {
            const piece = pieces[next++];
            if (piece) {
              const { after = 0, text = "", hex } = piece;
              timer = setTimeout(() => {
                out.enqueue(hex === undefined ? new TextEncoder().encode(text) : Buffer.from(hex, "hex"));
                resolve();
              }, after);
            } else if (ends !== "open") {
              if (ends === "closed") out.close();
              else out.error(new TypeError("terminated"));
              resolve();
            }
          }),
        cancel: () => {
          state.stopped = true;
          clearTimeout(timer);
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, state };
  }

  interface StreamCase extends Sender {
    quiet: number;
    limit: number;
    stopAfter?: number;
    expect: { lines: string[]; failure?: ExpectedFailure; took?: [number, number]; stopped?: boolean };
  }

  cases<StreamCase>(
    "call",
    "stream",
    {
      case: ["pieces", "ends", "quiet", "limit", "stopAfter"],
      expect: ["lines", "failure", "took", "stopped"],
    },
    async ({ quiet, limit, stopAfter, expect: expected, ...given }) => {
      // The same over a stream alone and over an answer to a request.
      for (const start of [
        (stream: ReadableStream<Uint8Array>) => linesOf(stream, { quiet, limit }),
        (stream: ReadableStream<Uint8Array>) =>
          requestLines("http://peer/", { quiet, limit, fetch: async () => new Response(stream) }),
      ]) {
        const { stream, state } = sender(given);
        const arrived: string[] = [];
        const following = async () => {
          for await (const line of start(stream)) {
            arrived.push(line);
            if (arrived.length === stopAfter) break;
          }
        };
        const { error, took } = await onVirtualClock(outcome(following()));
        expect(arrived).toEqual(expected.lines);
        expectFailure(error, expected.failure);
        expectTook(took, expected.took);
        if (expected.stopped) expect(state.stopped).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  interface DownloadCase extends Sender {
    stored: string | null;
    quiet: number;
    limit: number;
    digest?: "right" | "wrong";
    leaveAt?: number;
    expect: { stored: string | null; failure?: ExpectedFailure };
  }

  cases<DownloadCase>(
    "call",
    "download",
    {
      case: ["stored", "pieces", "ends", "quiet", "limit", "digest", "leaveAt"],
      expect: ["stored", "failure"],
    },
    async ({ stored, quiet, limit, digest, leaveAt, expect: expected, ...given }) => {
      const place = mkdtempSync(join(folder, "download-"));
      const path = join(place, "file");
      if (stored !== null) writeFileSync(path, stored);
      const whole = given.pieces.map(({ text }) => text).join("");
      const sha256 =
        digest === undefined
          ? null
          : createHash("sha256")
              .update(digest === "right" ? whole : "another one")
              .digest("hex");
      const caller = new AbortController();
      if (leaveAt !== undefined) setTimeout(() => caller.abort(), leaveAt);
      const { stream, state } = sender(given);
      const options = {
        quiet,
        limit,
        sha256,
        signal: caller.signal,
        fetch: async () => new Response(stream),
      };
      const { error } = await onVirtualClock(outcome(download("http://peer/file", path, options)));
      expectFailure(error, leaveAt === undefined ? expected.failure : { kind: "cancelled" });
      expect(existsSync(path) ? readFileSync(path, "utf8") : null).toBe(expected.stored);
      expect(readdirSync(place)).toEqual(expected.stored === null ? [] : ["file"]);
      if (error && given.ends === "open") expect(state.stopped).toBe(true);
    },
  );

  test("a stream that nobody reads waits, and that is no silence", async () => {
    const { stream } = sender({ pieces: [{ text: "a\n" }, { text: "b\n" }], ends: "closed" });
    const reading = linesOf(stream, { quiet: 1000, limit: 10 });
    expect((await onVirtualClock(reading.next())).value).toBe("a");
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await onVirtualClock(reading.next())).value).toBe("b");
  });

  test("a service that never answers is left after the silence", async () => {
    const never = () => new Promise<Response>(() => {});
    const reading = requestLines("http://peer/", { quiet: 1000, limit: 10, fetch: never });
    const { error, took } = await onVirtualClock(outcome(reading.next()));
    expectFailure(error, { kind: "timeout", peer: "peer" });
    expectTook(took, [1000, 1000]);
  });

  test("a wait that nobody can mean holds the others for a day at most", async () => {
    const pace = new Pace();
    pace.hold(new Failure("unavailable", "later", { retryAfter: Infinity }));
    expect(pace.held?.wait).toBe(86_400_000);
  });

  test("a timer of the platform that fires early does not end a call early", async () => {
    const set = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((then: () => void, time: number) =>
      set(then, time > 100 ? time - 20 : time)) as typeof setTimeout);
    const { error, took } = await onVirtualClock(
      outcome(call("peer", { within: 350 }, () => new Promise(() => {}))),
    );
    vi.restoreAllMocks();
    expectFailure(error, { kind: "timeout" });
    expectTook(took, [350, 360]);
  });

  test("a line whose pieces come in the same memory is whole", async () => {
    const memory = new Uint8Array(2);
    async function* sameMemory() {
      for (const piece of ["ab", "cd", "e\n"]) {
        memory.set(new TextEncoder().encode(piece));
        yield memory;
      }
    }
    expect((await linesOf(sameMemory(), { quiet: 1000, limit: 10 }).next()).value).toBe("abcde");
  });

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

/** What `program` and `lines` run. */
interface ProgramCase {
  script?: string;
  limit?: number;
  input?: string;
  inputLength?: number;
  accept?: number[];
}

interface ProgramExpect {
  failure?: ExpectedFailure;
  took?: [number, number];
  wrote?: string;
  leavesNothing?: boolean;
}

const PROGRAM = ["script", "limit", "input", "inputLength", "accept"];
const ENDS = ["failure", "took", "wrote", "leavesNothing"];

let marks = 0;

function prepare({ script, limit = 64 * 1024, input, inputLength, accept = [] }: ProgramCase) {
  const mark = `foundation-ts-${process.pid}-${marks++}`;
  const file = join(folder, mark);
  const long = inputLength === undefined ? undefined : "x".repeat(inputLength);
  const given = input ?? long;
  const path = script === undefined ? "a-program-that-does-not-exist" : "sh";
  const args = script === undefined ? [] : ["-c", script, mark, file];
  const options = { limit, accept, ...(given === undefined ? {} : { input: given }) };
  /** What is true once everything has come to its end. */
  const check = async ({ wrote, leavesNothing }: ProgramExpect) => {
    const written = () => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
    await vi.waitFor(() => expect(written()).toBe(wrote), 30_000);
    if (leavesNothing) await vi.waitFor(() => expectNothingLeft(mark), 30_000);
  };
  return { path, args, options, check };
}

let folder: string;
beforeAll(() => void (folder = mkdtempSync(join(tmpdir(), "foundation-"))));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

interface RunCase extends ProgramCase {
  within: number;
  expect: ProgramExpect & { answer?: string; answerLength?: number; status?: number };
}

cases<RunCase>(
  "call",
  "program",
  { case: [...PROGRAM, "within"], expect: [...ENDS, "answer", "answerLength", "status"] },
  async ({ within, expect: expected, ...given }) => {
    const { path, args, options, check } = prepare(given);
    const { value, error, took } = await outcome(() => program(path, args, { ...options, within }));
    const text = await outcome((async () => value?.text())());
    if (expected.answerLength === undefined) expect(text.value).toBe(expected.answer);
    else expect(text.value).toHaveLength(expected.answerLength);
    if (expected.status !== undefined) expect(value?.status).toBe(expected.status);
    expectFailure(error ?? text.error, expected.failure);
    expectTook(took, expected.took);
    await check(expected);
  },
  60_000,
);

interface LinesCase extends ProgramCase {
  quiet: number;
  errors?: boolean;
  stopAfter?: number;
  expect: ProgramExpect & { lines: string[] };
}

cases<LinesCase>(
  "call",
  "lines",
  { case: [...PROGRAM, "quiet", "errors", "stopAfter"], expect: [...ENDS, "lines"] },
  async ({ quiet, errors = false, stopAfter, expect: expected, ...given }) => {
    const { path, args, options, check } = prepare(given);
    const lines: string[] = [];
    const following = async () => {
      for await (const line of follow(path, args, { ...options, quiet, errors })) {
        lines.push(line);
        if (lines.length === stopAfter) break;
      }
    };
    const { error, took } = await outcome(following);
    expect(lines).toEqual(expected.lines);
    expectFailure(error, expected.failure);
    expectTook(took, expected.took);
    await check(expected);
  },
  60_000,
);

test("a reader that goes away while it waits for a line ends the program", async () => {
  const caller = new AbortController();
  const args = ["-c", "echo a; sleep 60"];
  const lines = follow("sh", args, { quiet: Infinity, limit: 100, signal: caller.signal });
  expect(await lines.next()).toEqual({ done: false, value: "a" });
  const next = outcome(lines.next());
  caller.abort();
  expectFailure((await next).error, { kind: "cancelled", peer: "sh" });
  expect(await lines.next()).toEqual({ done: true, value: undefined });
});

test("a caller that goes away ends the program, also while the reader is busy with a line", async () => {
  const caller = new AbortController();
  const mark = `foundation-ts-busy-${process.pid}`;
  const args = ["-c", "echo a; while :; do sleep 0.1; done", mark];
  const lines = follow("sh", args, { quiet: Infinity, limit: 100, signal: caller.signal });
  expect(await lines.next()).toEqual({ done: false, value: "a" });
  caller.abort();
  await vi.waitFor(() => expectNothingLeft(mark), 30_000);
  expectFailure((await outcome(lines.next())).error, { kind: "cancelled", peer: "sh" });
}, 60_000);

test("a program does not outlive the process that gave up on it", async () => {
  const mark = `foundation-ts-parent-${process.pid}`;
  const source = JSON.stringify(new URL("../src/node/index.ts", import.meta.url).href);
  const args = ["-c", "trap '' TERM; while :; do sleep 0.1; done", mark];
  const script = `import { program } from ${source};
    await program("sh", ${JSON.stringify(args)}, { within: 300, limit: 1 }).catch(({ kind }) => console.log(kind));`;
  const options = { within: 30_000, limit: 1000 };
  const parent = await program(process.execPath, ["--input-type=module", "-e", script], options);
  expect(parent.text()).toBe("timeout");
  await vi.waitFor(() => expectNothingLeft(mark), 1000);
}, 60_000);

async function expectNothingLeft(mark: string): Promise<void> {
  // Its way to say that nothing was found.
  const search = await program("pgrep", ["-f", mark], { within: 5000, limit: 1024, accept: [1] });
  expect(search.status).toBe(1);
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
      const { port } = server.address() as AddressInfo;
      if (path === "/moved") {
        response.writeHead(302, { location: `http://localhost:${port}/moved-here` }).end();
      }
      if (path === "/moved-elsewhere") {
        response
          .writeHead(302, { location: `http://elsewhere.localhost:${port}/moved-here?key=secret` })
          .end();
      }
      if (path === "/moved-here") response.end("moved here");
      if (path === "/short") {
        response.writeHead(200, { "content-length": "100" }).write("half", () => response.destroy());
      }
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
    // Another program can still look for a server that had this port before.
    expect(requests.filter((path) => path === "/starting")).toHaveLength(3);
  });

  interface RedirectCase {
    redirects: "follow" | "refuse";
    expect: { answer?: string; failure?: ExpectedFailure; reached: boolean };
  }

  cases<RedirectCase>(
    "call",
    "redirect",
    { case: ["redirects"], expect: ["answer", "failure", "reached"] },
    async ({ redirects, expect: expected }) => {
      const path = redirects === "follow" ? "/moved" : "/moved-elsewhere";
      const { value, error } = await outcome(request(`${url}${path}`, { ...options, redirects }));
      expect(value?.text()).toBe(expected.answer);
      expectFailure(error, expected.failure);
      expect(requests.includes("/moved-here")).toBe(expected.reached);
    },
  );

  test("a refusal that is about the person says so", async () => {
    const { error } = await outcome(request(`${url}/hanging`, { ...options, within: 1000 }));
    expect(error).toMatchObject({ kind: "refused", about: "denied" });
    expect((await outcome(request(`${url}/missing`, options))).error).toMatchObject({ about: undefined });
  });

  test("a service that asks for a wait is not asked again by calls that share the pace", async () => {
    const pace = new Pace();
    for (let time = 0; time < 2; time++) {
      const { error } = await outcome(request(`${url}/busy`, { ...options, pace }));
      expectFailure(error, { kind: "unavailable", reason: "restarting" });
    }
    expect(requests).toEqual(["/busy"]);
  });

  test("a file that was cut off on the way does not take its place", async () => {
    const path = join(folder, "cut");
    const failed = download(`${url}/short`, path, { quiet: 5000, limit: 1000, sha256: null });
    expectFailure((await outcome(failed)).error, { kind: "unavailable" });
    expect(existsSync(path)).toBe(false);
    await save(new Blob(["hello"]).stream(), path, { quiet: 5000, limit: 1000, sha256: null });
    expect(readFileSync(path, "utf8")).toBe("hello");
  });

  test("what nobody can read, and what nobody can write, ends a save without ending the program", async () => {
    const how = { quiet: 5000, limit: 1000, sha256: null };
    const path = join(folder, "saved");
    const missing = await outcome(save(createReadStream(join(folder, "nothing")), path, how));
    expectFailure(missing.error, { kind: "refused", reason: "ENOENT" });
    const garbled = Readable.from([Buffer.from("not packed")]).pipe(createGunzip());
    expectFailure((await outcome(save(garbled, path, how))).error, { kind: "unavailable" });
    const source = new PassThrough();
    const nowhere = await outcome(save(source, "/dev/null/file", how));
    expect(nowhere.error).toMatchObject({ kind: "refused", peer: "/dev/null/file" });
    expect(source.destroyed).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  test("a mistake in a request does not quote its secrets", async () => {
    const headers = { authorization: "Bearer sk-secret\nmore" };
    for (const running of [
      request(url, { ...options, headers }),
      request(url.replace("//", "//user:sk-secret@"), options),
    ]) {
      const { error } = await outcome(running);
      expectFailure(error, { kind: "broken" });
      expect(JSON.stringify(error) + String((error as Error).stack)).not.toContain("sk-secret");
    }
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
    ["wordy", { kind: "refused", reason: "400 Bad Request: no such field" }],
    ["cut", { kind: "unavailable", reason: "503 Service Unavailable: restarting" }],
    ["hanging", { kind: "refused", reason: "403 Forbidden: not yours", about: "denied" }],
  ] as const)("a refusal whose body is %s keeps its status and its words", async (path, expected) => {
    const { error } = await outcome(request(`${url}/${path}`, { within: 1000, limit: 1000 }));
    expectFailure(error, expected);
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
