import { backoff } from "./backoff.ts";
import { type Attempt, type CallOptions, call, checkCount, checkTime, chunksOf, sleep } from "./call.ts";
import { Failure, parseFailure, severed } from "./failure.ts";
import { Partial, tooLarge } from "./lines.ts";
import { isPlain } from "./plain.ts";

/** How many questions of the other side one side works on, and how much news waits. */
const MOST = 100;
/** How often the other side hears something within the silence it accepts. */
const SIGNS = 3;
/** Whoever asks for more signs of life than this gets this many. */
const SHORTEST_PAUSE = 50;
const LONGEST_PAUSE = 2 ** 31 - 1;
/** How long the reason for the end may take to leave. */
const LAST_WORD = 1000;
/** What a WebSocket may hold back before its sender waits. */
const MOST_HELD_BACK = 1024 * 1024;

/** What carries the messages of a link. Each one is a text without a line break. */
export interface Wire {
  /** What arrives, until the other side closes it. Throws when it is cut, or when a message is too long. */
  readonly messages: AsyncIterable<string>;
  /** Comes back when there is room for more. */
  send(text: string): Promise<void>;
  /** Ends it at once, also while it still opens, and with it `messages`. */
  close(): void;
}

export interface LinkOptions extends Pick<CallOptions, "signal"> {
  /** The other side, in words a person knows. */
  peer: string;
  /** Every version of its messages that this program speaks. */
  versions: readonly number[];
  /** How long opening may take, up to the first message of the other side, in milliseconds. */
  within: number;
  /** The longest silence of the other side, in milliseconds. It is told to say something three times as often. */
  quiet: number;
  /** Asks for what is true now, because whatever was told while there was no link is lost. News waits until it is done. `null` when this side needs nothing from the other. */
  catchUp: ((link: Link) => Promise<void>) | null;
  /** Answers a question. Its signal ends when nobody waits for the answer any more. `null` when this side answers none. */
  answer: ((question: unknown, asked: { signal: AbortSignal }) => unknown) | null;
  /** Hears what the other side tells, one after another. `null` when this side needs none of it. */
  news: ((news: unknown) => void | Promise<void>) | null;
  /** Called for each message that arrives. In supervised work, that is the sign of life of the run. */
  alive?: () => void;
}

/**
 * Opens a link over a wire. It has agreed on a version and caught up when this comes back.
 *
 * A link does not come back by itself. Open it in supervised work, which waits between two tries and says what stands in the way.
 *
 * ```ts
 * const worker = work({ quiet: 90_000, restarts: Infinity, needs: [online()] }, async ({ signal, alive }) => {
 *   const wire = socketWire(new WebSocket("wss://example.com/link"), 1024 * 1024);
 *   const catchUp = async (link: Link) => store.replaceAll(await link.ask("everything", { within: 10_000 }));
 *   const news = (change: unknown) => store.apply(change);
 *   const options = { peer: "Example", versions: [1], within: 10_000, quiet: 30_000, answer: null };
 *   const link = await openLink(wire, { ...options, catchUp, news, signal, alive });
 *   await link.ended;
 * });
 * ```
 */
export async function openLink(wire: Wire, options: LinkOptions): Promise<Link> {
  const { versions, within, quiet } = options;
  checkTime("within", within);
  checkTime("quiet", quiet);
  checkCount("versions", versions.length);
  const link = new Link(wire, options);
  await link.opened;
  return link;
}

/** A question that waits for its answer. */
interface Waiting {
  resolve: (answer: unknown) => void;
  reject: (failure: Failure) => void;
}

/** A link that is open. Both sides ask, answer, and tell. */
export class Link implements Disposable {
  /** Fails when the link ends, and comes back when this side closed it. */
  readonly ended: Promise<void>;
  /** Comes back when the link is open and has caught up. See {@link openLink}. */
  readonly opened: Promise<void>;
  readonly #wire: Wire;
  readonly #options: LinkOptions;
  #version = 0;
  #end: Failure | undefined;
  #settle: { open: () => void; close: () => void; fail: (failure: Failure) => void };
  readonly #waiting = new Map<number, Waiting>();
  #lastNumber = 0;
  /** The questions of the other side that somebody works on. */
  readonly #working = new Map<number, AbortController>();
  readonly #news: unknown[] = [];
  #isCaughtUp = false;
  #isHearing = false;
  #heard = performance.now();
  #said = performance.now();
  /** Since when the wire has had no room. */
  #stuckSince: number | undefined;
  #sending: Promise<void> = Promise.resolve();
  /** Ends when nothing arrives any more. */
  #reading: Promise<void> = Promise.resolve();
  /** Questions that were turned away and whose answers have not left. */
  #turnedAway = 0;
  #pause = LONGEST_PAUSE;
  readonly #timers = new Map<"hello" | "silence" | "sign", ReturnType<typeof setTimeout>>();

  /** Use {@link openLink}. */
  constructor(wire: Wire, options: LinkOptions) {
    this.#wire = wire;
    this.#options = options;
    const ended = later();
    const opened = later();
    this.ended = ended.promise;
    this.opened = opened.promise;
    for (const one of [ended, opened]) one.promise.catch(() => {});
    this.#settle = {
      open: opened.resolve,
      close: () => {
        ended.resolve();
        opened.reject(this.#end);
      },
      fail: (failure) => {
        ended.reject(failure);
        opened.reject(failure);
      },
    };
    const { signal, versions, within, quiet } = options;
    const close = () => this.close();
    if (signal?.aborted) {
      close();
      return;
    }
    signal?.addEventListener("abort", close, { once: true });
    this.ended.catch(() => {}).finally(() => signal?.removeEventListener("abort", close));
    this.#say({ hello: { versions, quiet: Math.round(quiet) } });
    const late = () => this.#stop(new Failure("timeout", `no hello within ${within} ms`));
    this.#timers.set("hello", setTimeout(late, within));
    this.#reading = this.#read();
  }

  /** The version both sides speak. */
  get version(): number {
    return this.#version;
  }

  /** Asks the other side. Check the shape of the answer before trusting it. */
  ask(question: unknown, options: Pick<CallOptions, "within" | "signal">): Promise<unknown> {
    const { within, signal } = options;
    const operation = (attempt: Attempt) => this.#ask(question, attempt.signal);
    return call(this.#options.peer, { within, signal }, operation);
  }

  #ask(question: unknown, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.#end) {
        reject(this.#end);
        return;
      }
      const id = ++this.#lastNumber;
      const text = encode({ id, ask: question ?? null });
      this.#waiting.set(id, { resolve, reject });
      let isSent = false;
      const withdraw = () => {
        if (this.#waiting.delete(id) && isSent && !this.#end) this.#say({ id, cancel: true });
      };
      signal.addEventListener("abort", withdraw, { once: true });
      void this.#send(text, () => (isSent = this.#waiting.has(id)));
    });
  }

  /** Tells the other side something. It comes back when the connection has taken it, which does not say that it arrived. */
  tell(news: unknown, options: Pick<CallOptions, "within" | "signal">): Promise<void> {
    const { within, signal } = options;
    return call(this.#options.peer, { within, signal }, async (attempt) => {
      if (this.#end) throw this.#end;
      await this.#send(encode({ news: news ?? null }), () => !attempt.signal.aborted);
      if (this.#end) throw this.#end;
    });
  }

  /** Ends the link. Its open questions fail as `cancelled`. */
  close(): void {
    this.#finish(new Failure("cancelled", "it was closed"), () => this.#settle.close(), true);
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** Something is wrong, and the other side hears what. */
  #stop(failure: Failure): void {
    this.#finish(failure, () => this.#settle.fail(this.#end!), true);
  }

  #finish(failure: Failure, settle: () => void, saysWhy: boolean): void {
    if (this.#end) return;
    const { reason } = failure;
    this.#end = failure.by(this.#options.peer, 1);
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#news.length = 0;
    for (const { reject } of this.#waiting.values()) reject(this.#end);
    this.#waiting.clear();
    for (const work of this.#working.values()) work.abort(this.#end);
    void this.#leave(saysWhy ? encode({ bye: reason }) : undefined);
    settle();
  }

  async #leave(lastWord: string | undefined): Promise<void> {
    if (lastWord !== undefined) {
      const waited = new AbortController();
      // The other side closes the connection when it hears that. A program tidies up first, and would be ended over it.
      const goodbye = this.#send(lastWord).then(() => this.#reading);
      await Promise.race([goodbye, sleep(LAST_WORD, waited.signal)]);
      waited.abort();
    }
    this.#wire.close();
  }

  #say(message: object): void {
    void this.#send(encode(message));
  }

  /** Sends one message after another, unless nobody wants that any more when its turn comes. It never throws, because a wire that fails ends the link. */
  #send(text: string, isWanted: () => boolean = () => true): Promise<void> {
    this.#sending = this.#sending.then(async () => {
      if (!isWanted()) return;
      this.#stuckSince = performance.now();
      try {
        await this.#wire.send(text);
        this.#said = performance.now();
      } catch (error) {
        // What arrives often says better why, such as the last words of a program.
        const waited = new AbortController();
        await Promise.race([this.ended.catch(() => {}), sleep(LAST_WORD, waited.signal)]);
        waited.abort();
        this.#lose(error);
      } finally {
        this.#stuckSince = undefined;
      }
    });
    return this.#sending;
  }

  /** The connection is gone, so nobody hears why. */
  #lose(error: unknown): void {
    const failure = severed(error);
    // The other side is still there when it only said too much.
    if (failure.kind === "too_large") this.#stop(failure);
    else this.#finish(failure, () => this.#settle.fail(this.#end!), false);
  }

  async #read(): Promise<void> {
    try {
      for await (const text of this.#wire.messages) {
        if (this.#end) continue;
        this.#heard = performance.now();
        this.#options.alive?.();
        this.#take(text);
      }
      this.#lose(new Failure("unavailable", "the connection closed"));
    } catch (error) {
      this.#lose(error);
    }
  }

  #take(text: string): void {
    const message = decode(text);
    if (this.#version === 0) {
      this.#greet(message);
      return;
    }
    if (!message || "hello" in message) {
      this.#stop(new Failure("broken", "it sent something that is no message"));
    } else if ("news" in message) {
      this.#hear(message.news);
    } else if (typeof message.bye === "string") {
      const failure = new Failure("unavailable", `it closed the link: ${message.bye}`);
      this.#finish(failure, () => this.#settle.fail(this.#end!), false);
    } else if (message.alive !== true && !this.#takeNumbered(message)) {
      this.#stop(new Failure("broken", "it sent something that is no message"));
    }
  }

  /** Takes what belongs to a question. Returns whether it did. */
  #takeNumbered(message: Record<string, unknown>): boolean {
    const { id } = message;
    if (typeof id !== "number") return false;
    if ("ask" in message) {
      if (this.#working.has(id)) return false;
      void this.#answer(id, message.ask);
      return true;
    }
    if (message.cancel === true) {
      this.#working.get(id)?.abort(new Failure("cancelled", "nobody waits for the answer any more"));
      return true;
    }
    // Nobody waits for one that was withdrawn.
    const waiting = this.#waiting.get(id);
    if ("answer" in message) {
      this.#waiting.delete(id);
      waiting?.resolve(message.answer);
      return true;
    }
    const failure = parseFailure(message.failure, message.denied === true);
    if (!failure) return false;
    this.#waiting.delete(id);
    waiting?.reject(failure);
    return true;
  }

  #greet(message: Record<string, unknown> | undefined): void {
    const hello = readHello(message);
    if (!hello) {
      this.#stop(new Failure("broken", "it did not begin with a hello"));
      return;
    }
    const { versions } = this.#options;
    const shared = versions.filter((version) => hello.versions.includes(version));
    if (shared.length === 0) {
      const theirs = hello.versions.join(", ");
      const reason = `the other side speaks version ${theirs}, and this one speaks ${versions.join(", ")}`;
      this.#stop(new Failure("refused", reason));
      return;
    }
    this.#version = Math.max(...shared);
    clearTimeout(this.#timers.get("hello"));
    this.#pause = Math.min(Math.max(hello.quiet / SIGNS, SHORTEST_PAUSE), LONGEST_PAUSE);
    this.#watch(this.#options.quiet);
    this.#giveSigns(this.#pause);
    void this.#open();
  }

  async #open(): Promise<void> {
    try {
      await this.#options.catchUp?.(this);
    } catch (error) {
      const { kind, message, retryAfter } = Failure.from(error);
      const details = retryAfter === undefined ? {} : { retryAfter };
      this.#stop(new Failure(kind, `it could not catch up: ${message}`, { ...details, cause: error }));
      return;
    }
    if (this.#end) return;
    this.#isCaughtUp = true;
    this.#settle.open();
    void this.#hearAll();
  }

  /** Looks whether the other side was silent for too long, or takes nothing any more. */
  #watch(time: number): void {
    const look = () => {
      const { quiet } = this.#options;
      const now = performance.now();
      if (now - this.#heard >= quiet) {
        this.#stop(new Failure("timeout", `it was silent for ${quiet} ms`));
      } else if (this.#stuckSince !== undefined && now - this.#stuckSince >= quiet) {
        this.#stop(new Failure("timeout", `it took no message for ${quiet} ms`));
      } else {
        this.#watch(Math.min(this.#heard, this.#stuckSince ?? this.#heard) + quiet - now);
      }
    };
    this.#timers.set("silence", setTimeout(look, time));
  }

  #giveSigns(time: number): void {
    const look = () => {
      const left = this.#said + this.#pause - performance.now();
      // One that waits for room would only wait longer.
      if (left <= 0 && this.#stuckSince === undefined) this.#say({ alive: true });
      this.#giveSigns(left > 0 ? left : this.#pause);
    };
    this.#timers.set("sign", setTimeout(look, time));
  }

  #hear(news: unknown): void {
    if (this.#options.news === null) return;
    if (this.#news.length >= MOST) {
      this.#stop(new Failure("unavailable", `${MOST} news wait already`));
      return;
    }
    this.#news.push(news);
    void this.#hearAll();
  }

  async #hearAll(): Promise<void> {
    if (!this.#isCaughtUp || this.#isHearing) return;
    this.#isHearing = true;
    try {
      while (this.#news.length > 0) await this.#options.news?.(this.#news.shift());
    } catch (error) {
      // What comes after it would build on something that is missing.
      const { kind, message } = Failure.from(error);
      this.#stop(new Failure(kind, `it could not take the news: ${message}`, { cause: error }));
    }
    this.#isHearing = false;
  }

  async #answer(id: number, question: unknown): Promise<void> {
    if (this.#working.size >= MOST) {
      const failure = new Failure("unavailable", `it is busy with ${MOST} other questions`);
      if (++this.#turnedAway > MOST) {
        this.#stop(new Failure("unavailable", "it asks more and more and takes no answers"));
        return;
      }
      await this.#send(encode({ id, failure }));
      this.#turnedAway--;
      return;
    }
    const work = new AbortController();
    this.#working.set(id, work);
    let text: string;
    try {
      const { answer } = this.#options;
      if (answer === null) throw new Failure("refused", "it answers no questions");
      text = encode({ id, answer: (await answer(question, { signal: work.signal })) ?? null });
    } catch (error) {
      const failure = Failure.from(error);
      text = encode({ id, failure, ...(failure.about === "denied" ? { denied: true } : {}) });
    }
    await this.#send(text, () => !work.signal.aborted);
    // Only now, because until then it takes up room here.
    this.#working.delete(id);
  }
}

interface Later {
  promise: Promise<void>;
  resolve: () => void;
  reject: (failure: unknown) => void;
}

/** Not every phone has `Promise.withResolvers`. */
function later(): Later {
  let settle: Pick<Later, "resolve" | "reject"> | undefined;
  const promise = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle! };
}

function encode(message: object): string {
  return JSON.stringify(message);
}

function decode(text: string): Record<string, unknown> | undefined {
  try {
    const message: unknown = JSON.parse(text);
    return isPlain(message) && !Array.isArray(message) ? { ...message } : undefined;
  } catch {
    return undefined;
  }
}

function readHello(
  message: Record<string, unknown> | undefined,
): { versions: number[]; quiet: number } | undefined {
  const hello = message?.hello;
  if (!isPlain(hello) || !("versions" in hello) || !("quiet" in hello)) return undefined;
  const { versions, quiet } = hello;
  if (!Array.isArray(versions) || typeof quiet !== "number" || !(quiet >= 0)) return undefined;
  const numbers = versions.filter((version) => typeof version === "number");
  return numbers.length === versions.length ? { versions: numbers, quiet } : undefined;
}

/** A wire over a stream of bytes, where each message is a line of at most `limit` bytes. */
export function streamWire(
  incoming: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  outgoing: Pick<Wire, "send" | "close">,
  limit: number,
): Wire {
  checkCount("limit", limit);
  const over = new AbortController();
  return {
    messages: messagesOf(incoming, limit, over.signal),
    send: (text) => outgoing.send(`${text}\n`),
    close: () => {
      over.abort(new Failure("cancelled", "it was closed"));
      outgoing.close();
    },
  };
}

async function* messagesOf(
  incoming: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  limit: number,
  signal: AbortSignal,
): AsyncGenerator<string, void> {
  const partial = new Partial(limit, "message");
  const chunks = chunksOf(incoming, signal);
  // Not when a message is too long, because the way in can be the way out too, and the reason has to leave first.
  const letGo = () => void chunks.return().catch(() => {});
  if (signal.aborted) letGo();
  signal.addEventListener("abort", letGo, { once: true });
  // Half a message at the end is none.
  for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
    yield* partial.lines(next.value);
  }
}

/** The part of a WebSocket that a wire needs. That of a browser, of Node, of a Worker, and of the package `ws` have it. */
export interface SocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(text: string): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { reason: string }) => void): void;
  addEventListener(type: "error", listener: (event: object) => void): void;
}

/** A wire over a WebSocket, which may still be on its way to open, with messages of at most `limit` bytes. The one a server accepted fits too. */
export function socketWire(socket: SocketLike, limit: number): Wire {
  checkCount("limit", limit);
  const arrived: string[] = [];
  let end: Failure | undefined;
  let isClosed = false;
  let wake: (() => void) | undefined;
  const finish = (failure: Failure) => {
    end ??= failure;
    wake?.();
  };
  socket.addEventListener("message", ({ data }) => {
    if (end) return;
    if (typeof data !== "string") finish(new Failure("broken", "it sent something that is no message"));
    else if (isLonger(data, limit)) finish(tooLarge("message", limit));
    else arrived.push(data);
    wake?.();
  });
  socket.addEventListener("close", ({ reason }) => {
    isClosed = true;
    finish(new Failure("unavailable", reason ? `the connection closed: ${reason}` : "the connection closed"));
  });
  // The close that follows ends it. Without this, a server would see an error that nobody took.
  socket.addEventListener("error", (event) => {
    const words = "message" in event && typeof event.message === "string" ? event.message : "";
    finish(new Failure("unavailable", words || "the connection failed"));
  });
  return {
    messages: (async function* () {
      for (;;) {
        const text = arrived.shift();
        if (text !== undefined) yield text;
        else if (end) throw end;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    })(),
    send: async (text) => {
      const isFull = () => socket.readyState === 0 || (socket.bufferedAmount ?? 0) > MOST_HELD_BACK;
      // A WebSocket does not say when it has room again.
      for (let looks = 1; !isClosed && socket.readyState <= 1 && isFull(); looks++) {
        await sleep(backoff(looks, 200), new AbortController().signal);
      }
      if (isClosed || socket.readyState !== 1)
        throw end ?? new Failure("unavailable", "the connection closed");
      socket.send(text);
    },
    close: () => {
      finish(new Failure("cancelled", "it was closed"));
      socket.close();
    },
  };
}

function isLonger(text: string, limit: number): boolean {
  // One unit of a text takes three bytes at most.
  return (
    text.length > limit || (text.length * 3 > limit && new TextEncoder().encode(text).byteLength > limit)
  );
}
