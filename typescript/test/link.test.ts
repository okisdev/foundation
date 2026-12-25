import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Socket as NodeSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  Failure,
  type Kind,
  type Link,
  openLink,
  type SocketLike,
  socketWire,
  streamWire,
  type Wire,
} from "../src/index.ts";
import { pipeWire, program, talk } from "../src/node/index.ts";
import {
  cases,
  type ExpectedFailure,
  expectFailure,
  expectTook,
  only,
  onVirtualClock,
  outcome,
} from "./standard.ts";

interface Said {
  at: number;
  message?: unknown;
  text?: string;
  closed?: boolean;
  cut?: boolean;
}

interface Done {
  at: number;
  ask?: string;
  within?: number;
  tell?: unknown;
  close?: boolean;
}

interface LinkCase {
  versions: number[];
  quiet: number;
  limit: number;
  within: number;
  peer: Said[];
  catchUp?: string;
  answers?: {
    with?: unknown;
    failure?: { kind: Kind; reason: string; denied?: boolean };
    crash?: string;
    after?: number;
  };
  do?: Done[];
  at: number;
  expect: {
    version?: number;
    answers: { answer?: unknown; failure?: ExpectedFailure; took: [number, number] }[];
    news: unknown[];
    sent: unknown[];
    signs?: [number, number];
    stopped?: boolean;
    ended?: { at: [number, number]; failure?: ExpectedFailure };
  };
}

const wait = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time));

/** A peer at the other end of a stream of bytes. */
function overStream(said: Said[], limit: number, sent: string[]): Wire {
  let next = 0;
  const started = performance.now();
  const stream = new ReadableStream<Uint8Array>({
    async pull(out) {
      const one = said[next++];
      if (!one) return new Promise(() => {});
      only(one, ["at", "message", "text", "closed", "cut"]);
      const left = started + one.at - performance.now();
      if (left > 0) await wait(left);
      if (one.closed) out.close();
      else if (one.cut) out.error(new Error("read ECONNRESET"));
      else out.enqueue(new TextEncoder().encode(`${one.text ?? JSON.stringify(one.message)}\n`));
    },
  });
  const send = async (text: string) => {
    expect(text.endsWith("\n")).toBe(true);
    sent.push(text);
  };
  return streamWire(stream, { send, close: () => {} }, limit);
}

/** The same peer at the other end of a WebSocket. */
class Socket implements SocketLike {
  readonly #events = new EventTarget();
  readyState = 1;
  bufferedAmount = 0;
  readonly #sent: string[];
  constructor(sent: string[]) {
    this.#sent = sent;
  }
  addEventListener(type: string, listener: (event: never) => void) {
    this.#events.addEventListener(type, listener as (event: Event) => void);
  }
  send(text: string) {
    this.#sent.push(text);
  }
  close() {
    this.readyState = 3;
  }
  end(reason: string) {
    this.readyState = 3;
    this.#events.dispatchEvent(Object.assign(new Event("close"), { reason }));
  }
  hear(data: unknown) {
    if (this.readyState < 2) this.#events.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function overSocket(said: Said[], limit: number, sent: string[]): Wire {
  const socket = new Socket(sent);
  for (const one of said) {
    setTimeout(() => {
      if (one.closed || one.cut) socket.end("");
      else socket.hear(one.text ?? JSON.stringify(one.message));
    }, one.at);
  }
  return socketWire(socket, limit);
}

describe("on a virtual clock", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const runCase = async (given: LinkCase, start: typeof overStream) => {
    const {
      versions,
      quiet,
      limit,
      within,
      peer,
      catchUp,
      answers,
      do: actions = [],
      expect: expected,
    } = given;
    const sent: string[] = [];
    const news: unknown[] = [];
    let stopped = false;
    let signsHeard = 0;
    const started = performance.now();
    const wire = start(peer, limit, sent);
    const opening = openLink(wire, {
      peer: "peer",
      versions,
      within,
      quiet,
      catchUp:
        catchUp === undefined
          ? null
          : async (link) => void news.push(await link.ask(catchUp, { within: 60_000 })),
      answer: answers
        ? async (_, { signal }) => {
            only(answers, ["with", "failure", "crash", "after"]);
            signal.addEventListener("abort", () => (stopped = true));
            await wait(answers.after ?? 0);
            if (answers.crash) throw new Error(answers.crash);
            if (answers.failure) {
              const { kind, reason, denied } = answers.failure;
              throw new Failure(kind, reason, { about: denied ? "denied" : undefined });
            }
            return answers.with;
          }
        : null,
      news: (one) => void news.push(one),
      alive: () => {
        signsHeard++;
      },
    });
    let link: Link | undefined;
    let ended: { at: number; failure?: unknown } | undefined;
    const life = opening
      .then((opened) => {
        link = opened;
        return opened.ended;
      })
      .then(
        () => (ended = { at: performance.now() - started }),
        (failure: unknown) => (ended = { at: performance.now() - started, failure }),
      );
    const doing = actions.map(async (action) => {
      only(action, ["at", "ask", "within", "tell", "close"]);
      await wait(action.at);
      if (action.ask !== undefined) {
        return outcome((async () => (await opening).ask(action.ask, { within: action.within! }))());
      }
      if (action.close) (await opening).close();
      else await (await opening).tell(action.tell, { within: 1000 });
      return undefined;
    });
    await vi.advanceTimersByTimeAsync(given.at);
    const answered = (await Promise.all(doing)).filter((one) => one !== undefined);
    expect(answered).toHaveLength(expected.answers.length);
    for (const [index, { value, error, took }] of answered.entries()) {
      const { answer, failure, took: range } = expected.answers[index]!;
      expect(value).toEqual(answer);
      expectFailure(error, failure);
      expectTook(took, range);
    }
    expect(news).toEqual(expected.news);
    const messages = sent.map((text) => JSON.parse(text));
    const signs = messages.filter((message) => message.alive === true).length;
    expect(messages.filter((message) => message.alive !== true)).toEqual(expected.sent);
    if (expected.signs) {
      expect(signs).toBeGreaterThanOrEqual(expected.signs[0]);
      expect(signs).toBeLessThanOrEqual(expected.signs[1]);
    }
    if (expected.version !== undefined && link) expect(link.version).toBe(expected.version);
    if (expected.stopped !== undefined) expect(stopped).toBe(expected.stopped);
    expect(signsHeard > 0).toBe(peer.some((one) => one.message !== undefined && !isLong(one, limit)));
    if (expected.ended) {
      expect(ended).toBeDefined();
      expectTook(ended!.at, expected.ended.at);
      expectFailure(ended!.failure, expected.ended.failure);
    } else {
      expect(ended).toBeUndefined();
      link!.close();
    }
    await vi.advanceTimersByTimeAsync(20_000);
    await life;
    expect(vi.getTimerCount()).toBe(0);
  };
  const isLong = ({ message }: Said, limit: number) => JSON.stringify(message).length > limit;

  cases<LinkCase>(
    "link",
    "link",
    {
      case: ["versions", "quiet", "limit", "within", "peer", "catchUp", "answers", "do", "at"],
      expect: ["version", "answers", "news", "sent", "signs", "stopped", "ended"],
    },
    async (given) => {
      await runCase(given, overStream);
      await runCase(given, overSocket);
    },
  );

  const options = {
    peer: "peer",
    versions: [1],
    within: 1000,
    quiet: 30_000,
    catchUp: null,
    answer: null,
    news: null,
  };
  const hello = { at: 0, message: { hello: { versions: [1], quiet: 30_000 } } };

  test("a peer that asks without end and takes no answers ends the link", async () => {
    const asks = Array.from({ length: 300 }, (_, index) => ({
      at: 500,
      message: { id: index + 1, ask: "a" },
    }));
    const wire = overStream([hello, ...asks], 1000, []);
    let isStuck = false;
    const send = (text: string) => (isStuck ? new Promise<void>(() => {}) : wire.send(text));
    const link = await onVirtualClock(openLink({ ...wire, send }, options));
    isStuck = true;
    expectFailure((await onVirtualClock(outcome(link.ended))).error, {
      kind: "unavailable",
      reason: "takes no answers",
    });
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("an answer that nobody waits for any more is not sent, however long it had to wait", async () => {
    const sent: string[] = [];
    const asks = [1, 2, 3].map((id) => ({ at: 100, message: { id, ask: "a" } }));
    const cancels = [2, 3].map((id) => ({ at: 200, message: { id, cancel: true } }));
    const wire = overStream([hello, ...asks, ...cancels], 1000, sent);
    let free = () => {};
    let isStuck = false;
    const send = async (text: string) => {
      if (isStuck) await new Promise<void>((resolve) => (free = resolve));
      await wire.send(text);
    };
    const link = await onVirtualClock(openLink({ ...wire, send }, { ...options, answer: () => "yes" }));
    isStuck = true;
    await vi.advanceTimersByTimeAsync(300);
    isStuck = false;
    free();
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.slice(1).map((text) => JSON.parse(text))).toEqual([{ id: 1, answer: "yes" }]);
    link.close();
    await vi.advanceTimersByTimeAsync(2000);
  });

  test("news whose time is over before its turn is not sent", async () => {
    const sent: string[] = [];
    const wire = overStream([hello], 1000, sent);
    let free = () => {};
    let isStuck = false;
    const send = async (text: string) => {
      if (isStuck) await new Promise<void>((resolve) => (free = resolve));
      await wire.send(text);
    };
    const link = await onVirtualClock(openLink({ ...wire, send }, options));
    isStuck = true;
    const first = link.tell("a", { within: 5000 });
    const second = outcome(link.tell("b", { within: 100 }));
    const third = outcome(link.ask("c", { within: 100 }));
    expectFailure((await onVirtualClock(second)).error, { kind: "timeout" });
    expectFailure((await onVirtualClock(third)).error, { kind: "timeout" });
    isStuck = false;
    free();
    await onVirtualClock(first);
    await onVirtualClock(link.tell("b", { within: 100 }));
    expect(sent.slice(1).map((text) => JSON.parse(text))).toEqual([{ news: "a" }, { news: "b" }]);
    link.close();
    await vi.advanceTimersByTimeAsync(2000);
  });

  test("a peer that talks and takes nothing ends the link", async () => {
    const said = Array.from({ length: 100 }, (_, index) => ({ at: index * 1000, message: { alive: true } }));
    const wire = overStream([hello, ...said], 1000, []);
    let isStuck = false;
    const send = (text: string) => (isStuck ? new Promise<void>(() => {}) : wire.send(text));
    const link = await onVirtualClock(openLink({ ...wire, send }, options));
    isStuck = true;
    const { error } = await onVirtualClock(outcome(link.ask("a", { within: 1000 })));
    expectFailure(error, { kind: "timeout", reason: "no answer within 1000 ms" });
    const { error: ended, took } = await onVirtualClock(outcome(link.ended));
    expectFailure(ended, { kind: "timeout", reason: "it took no message for 30000 ms" });
    expectTook(took, [28_000, 30_000]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("news that cannot be taken ends the link, because what follows builds on it", async () => {
    const taken: unknown[] = [];
    const said = [1, 2, 3].map((news) => ({ at: 10, message: { news } }));
    const news = (one: unknown) => {
      if (one === 2) throw new Error("no such row");
      taken.push(one);
    };
    const link = await onVirtualClock(openLink(overStream([hello, ...said], 1000, []), { ...options, news }));
    expectFailure((await onVirtualClock(outcome(link.ended))).error, {
      kind: "broken",
      reason: "no such row",
    });
    expect(taken).toEqual([1]);
  });

  test("a caller that goes away ends the link, also before it opened", async () => {
    const caller = new AbortController();
    const link = await onVirtualClock(
      openLink(overStream([hello], 1000, []), { ...options, signal: caller.signal }),
    );
    caller.abort();
    await link.ended;
    const opening = outcome(openLink(overStream([], 1000, []), { ...options, signal: caller.signal }));
    expectFailure((await onVirtualClock(opening)).error, { kind: "cancelled" });
    const later = new AbortController();
    setTimeout(() => later.abort(), 100);
    const slow = outcome(openLink(overStream([], 1000, []), { ...options, signal: later.signal }));
    const { error, took } = await onVirtualClock(slow);
    expectFailure(error, { kind: "cancelled" });
    expectTook(took, [100, 110]);
  });

  test("a WebSocket that is still opening gets its messages later", async () => {
    const sent: string[] = [];
    const socket = new Socket(sent);
    socket.readyState = 0;
    const opening = openLink(socketWire(socket, 1000), options);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([]);
    socket.readyState = 1;
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveLength(1);
    socket.hear(JSON.stringify(hello.message));
    (await opening).close();
    await vi.advanceTimersByTimeAsync(2000);
    expect([sent.length, vi.getTimerCount()]).toEqual([2, 0]);
  });
});

/** A program at the other end of its own input and output. */
const other = (body: string) => {
  const from = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    import { openLink } from ${from("../src/index.ts")};
    import { stdioWire } from ${from("../src/node/index.ts")};
    const options = { peer: "app", versions: [1, 2], within: 10_000, quiet: 10_000, catchUp: null, news: null };
    ${body}`;
  return ["--input-type=module", "-e", script];
};
const options = {
  peer: "helper",
  versions: [2, 3],
  within: 20_000,
  quiet: 10_000,
  catchUp: null,
  answer: null,
  news: null,
};

test("two programs talk over a link, letters of every size included", async () => {
  const args = other(`
    const answer = (question) => question === "pid" ? process.pid : question.toUpperCase();
    const link = await openLink(stdioWire(2 ** 22), { ...options, answer });
    await link.ended.catch(() => {});`);
  const link = await openLink(talk(process.execPath, args, { limit: 2 ** 22 }), options);
  expect(link.version).toBe(2);
  const long = "é🙂漢".repeat(100_000);
  expect(await link.ask(long, { within: 20_000 })).toBe(long.toUpperCase());
  const pid = await link.ask("pid", { within: 20_000 });
  link.close();
  await link.ended;
  await vi.waitFor(async () => {
    const left = await program("ps", ["-p", String(pid)], { within: 5000, limit: 1000, accept: [1] });
    expect(left.status).toBe(1);
  }, 10_000);
}, 60_000);

test("a program that hears the end can tidy up before it is stopped", async () => {
  const folder = mkdtempSync(join(tmpdir(), "foundation-"));
  const file = join(folder, "tidy");
  try {
    const args = other(`
      const { writeFileSync } = await import("node:fs");
      const link = await openLink(stdioWire(1000), { ...options, answer: null });
      await link.ended.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 200));
      writeFileSync(${JSON.stringify(file)}, "tidy");`);
    const link = await openLink(talk(process.execPath, args, { limit: 1000 }), options);
    link.close();
    await vi.waitFor(() => expect(existsSync(file)).toBe(true), 10_000);
  } finally {
    rmSync(folder, { recursive: true });
  }
}, 60_000);

test("a program that dies ends the link with its last words", async () => {
  const args = other(`
    const answer = () => { console.error("out of memory"); process.exit(3); };
    const link = await openLink(stdioWire(1000), { ...options, answer });
    await link.ended;`);
  const link = await openLink(talk(process.execPath, args, { limit: 1000 }), options);
  const asked = await outcome(link.ask("anything", { within: 20_000 }));
  expectFailure(asked.error, { kind: "unavailable", reason: "out of memory", peer: "helper" });
  expectFailure((await outcome(link.ended)).error, { kind: "unavailable", reason: "out of memory" });
}, 60_000);

test("a program that is not there ends the link before it opens", async () => {
  const opening = openLink(talk("a-program-that-does-not-exist", [], { limit: 1000 }), options);
  expectFailure((await outcome(opening)).error, { kind: "refused", reason: "ENOENT" });
});

test("the program ends when the app that started it is gone", async () => {
  const mark = `foundation-ts-talk-${process.pid}`;
  const args = other(`
    const link = await openLink(stdioWire(1000), { ...options, answer: null });
    await link.ended.catch(() => {});`);
  const source = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    import { openLink } from ${source("../src/index.ts")};
    import { talk } from ${source("../src/node/index.ts")};
    const args = ${JSON.stringify([...args, mark])};
    await openLink(talk(process.execPath, args, { limit: 1000 }), ${JSON.stringify(options)});
    process.kill(process.pid, "SIGKILL");`;
  const parent = program(process.execPath, ["--input-type=module", "-e", script], {
    within: 30_000,
    limit: 1000,
  });
  expectFailure((await outcome(parent)).error, { kind: "refused", reason: "SIGKILL" });
  await vi.waitFor(async () => {
    const left = await program("pgrep", ["-f", mark], { within: 5000, limit: 1000, accept: [1] });
    expect(left.status).toBe(1);
  }, 20_000);
}, 60_000);

test("the reason for the end gets out over a socket, whose two directions are one", async () => {
  const folder = mkdtempSync(join(tmpdir(), "f-"));
  const path = join(folder, "s");
  const accepted = Promise.withResolvers<NodeSocket>();
  const server = createServer(accepted.resolve);
  await new Promise<void>((resolve) => void server.listen(path, resolve));
  try {
    const near = connect(path);
    const far = await accepted.promise;
    const open = (socket: NodeSocket, limit: number) =>
      openLink(pipeWire(socket, socket, limit), { ...options, news: () => {} });
    const [one, second] = await Promise.all([open(near, 10_000), open(far, 1000)]);
    await one.tell("x".repeat(2000), { within: 5000 });
    expectFailure((await outcome(second.ended)).error, { kind: "too_large", reason: "1000 bytes" });
    expectFailure((await outcome(one.ended)).error, {
      kind: "unavailable",
      reason: "larger than 1000 bytes",
    });
  } finally {
    server.close();
    rmSync(folder, { recursive: true });
  }
}, 30_000);
