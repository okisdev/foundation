// oxlint-disable-next-line no-restricted-imports -- this is the way through
import { type ChildProcess, spawn } from "node:child_process";
import { basename } from "node:path";
import type { Readable, Writable } from "node:stream";

import { type CallOptions, call, checkCount, join } from "../call.ts";
import { Failure, LONGEST_REASON, wordsOf } from "../failure.ts";
import { checkQuiet, Partial, tooLarge, whenSilent } from "../lines.ts";
import { streamWire, type Wire } from "../link.ts";

/** What every program needs to start, and none of it a secret. */
const BASICS = ["PATH", "HOME", "USER", "LANG", "TMPDIR"];
/** Enough for every character a reason can hold. */
const LAST_WORDS = 8 * 1024;
/** How long a program may tidy up once it was asked to end. */
const GRACE = 2000;

interface StartOptions {
  /** Variables of this process to pass on, by name. */
  grants?: readonly string[];
  /** Variables to give the program. */
  variables?: Readonly<Record<string, string>>;
  /** The folder to run in, instead of the current one. */
  directory?: string;
  /** What the program can read. Without it, its input is at its end from the start. */
  input?: string | Uint8Array;
  /** Statuses besides zero that are answers and no refusals, such as the 1 with which a search says that it found nothing. */
  accept?: readonly number[];
}

export interface ProgramOptions extends StartOptions, Omit<CallOptions, "attempts"> {
  /** The largest output to accept, in bytes. */
  limit: number;
}

export interface FollowOptions extends StartOptions, Pick<CallOptions, "signal"> {
  /** The longest it may print nothing while somebody waits for a line, in milliseconds. With `Infinity`, only its reader ends it. */
  quiet: number;
  /** The longest line, in bytes. */
  limit: number;
  /** Follows the lines of its error output too. */
  errors?: boolean;
}

/** What a program printed. */
export interface Output {
  stdout: Uint8Array;
  /** How it ended: zero, or one of those in `accept`. */
  status: number;
  /** The output as text, without the line break at its end. Output that is no text is a `broken` failure. */
  text: () => string;
}

/**
 * Runs a child process to its end. It is a call, and it gets only the variables it was given.
 *
 * Whatever it started ends with it, except for a program that moves into a process group of its own. One that has to stop is asked to first, and made to 2 seconds later, which the caller does not wait for. A status other than zero is a refusal with its error output as the reason, unless `accept` names it.
 *
 * ```ts
 * const head = await program("git", ["rev-parse", "HEAD"], { within: 5000, limit: 1024 });
 * ```
 */
export async function program(
  path: string,
  args: readonly string[],
  options: ProgramOptions,
): Promise<Output> {
  const { within, signal, limit, accept = [] } = options;
  checkCount("limit", limit, 0);
  const name = basename(path);
  return call(name, { within, signal }, async (attempt) => {
    const running = new Running(path, args, options);
    try {
      const words = new Words();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const turn = await running.turn(attempt.signal);
        words.add(turn);
        if (turn.from === "output") {
          chunks.push(turn.chunk);
          size += turn.chunk.byteLength;
          if (size > limit) throw tooLarge("answer", limit);
        } else if (turn.from === "end") {
          const status = words.judge(turn, accept);
          const stdout = join(chunks, size);
          return { stdout, status, text: () => textOf(name, stdout).replace(/[\r\n]+$/, "") };
        }
      }
    } finally {
      running.stop();
    }
  });
}

/**
 * Runs a child process and follows what it prints, line by line, for as long as somebody reads. Leaving the loop ends the program.
 *
 * The program waits while nobody takes its lines. When it fails, its lines come first and the {@link Failure} after them. Bytes that are no text are replaced.
 *
 * ```ts
 * for await (const line of follow("make", [], { quiet: 60_000, limit: 64 * 1024 })) console.log(line);
 * ```
 */
export async function* follow(
  path: string,
  args: readonly string[],
  options: FollowOptions,
): AsyncGenerator<string, void> {
  const { quiet, signal, limit, errors = false, accept = [] } = options;
  checkQuiet(quiet);
  checkCount("limit", limit, 0);
  const over = new AbortController();
  let running: Running | undefined;
  const leave = () => {
    over.abort(new Failure("cancelled", "the caller went away"));
    // Not only when the next line is asked for, because the reader can be busy with the last one.
    running?.stop();
  };
  if (signal?.aborted) leave();
  signal?.addEventListener("abort", leave, { once: true });
  try {
    over.signal.throwIfAborted();
    running = new Running(path, args, options);
    const words = new Words();
    const printed = new Partial(limit);
    const complained = new Partial(limit);
    for (;;) {
      const timer = whenSilent(quiet, (failure) => over.abort(failure));
      const turn = await running.turn(over.signal).finally(() => clearTimeout(timer));
      words.add(turn);
      if (turn.from === "end") {
        yield* printed.rest();
        yield* complained.rest();
        words.judge(turn, accept);
        return;
      }
      if (turn.from === "output") yield* printed.lines(turn.chunk);
      else if (errors) yield* complained.lines(turn.chunk);
    }
  } catch (error) {
    throw Failure.from(error).by(basename(path), 1);
  } finally {
    signal?.removeEventListener("abort", leave);
    running?.stop();
  }
}

export interface TalkOptions extends Omit<StartOptions, "input" | "accept"> {
  /** The longest message, in bytes. */
  limit: number;
}

/**
 * Starts a program that stays and talks over its input and output, as the wire of a link. Closing the link ends the program.
 *
 * What it says on its error output is the reason when it fails. The program itself opens its end with {@link stdioWire}.
 */
export function talk(path: string, args: readonly string[], options: TalkOptions): Wire {
  const { limit } = options;
  checkCount("limit", limit);
  const running = new Running(path, args, options, true);
  const over = new AbortController();
  const messages = async function* () {
    const partial = new Partial(limit, "message");
    const words = new Words();
    for (;;) {
      const turn = await running.turn(over.signal);
      words.add(turn);
      if (turn.from === "output") yield* partial.lines(turn.chunk);
      if (turn.from === "end") {
        try {
          words.judge(turn, []);
        } catch (error) {
          // One that is started again can work, so this is no refusal.
          throw new Failure("unavailable", wordsOf(Failure.from(error)));
        }
        return;
      }
    }
  };
  return {
    messages: messages(),
    send: (text) => running.write(`${text}\n`),
    close: () => {
      over.abort(new Failure("cancelled", "it was closed"));
      running.stop();
    },
  };
}

/** The input and output of this program as a wire, for one that was started by {@link talk}. Nothing else may print there, so log to the error output. */
export function stdioWire(limit: number): Wire {
  return pipeWire(process.stdin, process.stdout, limit);
}

/** A wire over streams of Node, such as both directions of a local socket. */
export function pipeWire(incoming: Readable, outgoing: Writable, limit: number): Wire {
  // A write that fails says so itself.
  outgoing.on("error", () => {});
  const send = (text: string) => writeTo(outgoing, text);
  return streamWire(incoming, { send, close: () => void outgoing.end() }, limit);
}

function writeTo(outgoing: Writable, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    outgoing.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

/** The last of what a program said, where it says why it gave up. */
class Words {
  #printed = new Uint8Array();
  #complained = new Uint8Array();

  add(turn: Turn): void {
    if (turn.from === "output") this.#printed = lastBytes(this.#printed, turn.chunk);
    if (turn.from === "errors") this.#complained = lastBytes(this.#complained, turn.chunk);
  }

  /** The status when it is an answer. Otherwise it throws a refusal in the words of the program. */
  judge({ status, how }: End, accept: readonly number[]): number {
    if (status !== null && (status === 0 || accept.includes(status))) return status;
    const words = lastOf(this.#complained) || lastOf(this.#printed);
    throw new Failure("refused", words || `it ended with ${how}`);
  }
}

function lastBytes(kept: Uint8Array, chunk: Uint8Array): Uint8Array<ArrayBuffer> {
  return join([kept, chunk], kept.byteLength + chunk.byteLength).slice(-LAST_WORDS);
}

interface End {
  from: "end";
  /** Nothing when a signal ended it. */
  status: number | null;
  how: string;
}

type Turn = { from: "output" | "errors"; chunk: Uint8Array } | End;

/** Every program that has not ended. Nobody is left to force one when this process ends. */
const alive = new Set<Running>();
const endAll = () => {
  for (const running of alive) running.kill();
};

/** A program in a process group of its own. */
class Running {
  readonly #child: ChildProcess;
  #ended: End | undefined;
  #broken: { error: unknown } | undefined;
  #isStopping = false;
  #wake: () => void = () => {};

  constructor(path: string, args: readonly string[], options: StartOptions, talks = false) {
    const { grants = [], variables, directory, input } = options;
    const env: Record<string, string> = {};
    for (const name of [...BASICS, ...grants]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    Object.assign(env, variables);
    const child = spawn(path, args, {
      cwd: directory,
      env,
      stdio: [input === undefined && !talks ? "ignore" : "pipe", "pipe", "pipe"],
      // Its own group, so that everything it starts can be ended with it.
      detached: true,
    });
    this.#child = child;
    const wake = () => this.#wake();
    child.once("error", (error) => {
      this.#broken = { error };
      wake();
    });
    child.once("exit", (status, signal) => {
      this.#ended = { from: "end", status, how: signal ? `signal ${signal}` : `status ${status}` };
      // Programs it left behind still hold its output open.
      if (!this.#isStopping) {
        this.kill();
        this.#forget();
      }
      wake();
    });
    for (const output of [child.stdout, child.stderr]) {
      output?.on("readable", wake).on("close", wake).on("error", wake);
    }
    // It may take no more of its input than it needs.
    child.stdin?.on("error", () => {});
    if (!talks) child.stdin?.end(input);
    if (alive.size === 0) process.once("exit", endAll);
    alive.add(this);
  }

  write(text: string): Promise<void> {
    const { stdin } = this.#child;
    if (!stdin?.writable) return Promise.reject(new Failure("unavailable", "it reads nothing any more"));
    return writeTo(stdin, text);
  }

  /** Waits for the next thing to happen. */
  async turn(signal: AbortSignal): Promise<Turn> {
    const { stdout, stderr } = this.#child;
    for (;;) {
      signal.throwIfAborted();
      if (this.#broken) throw this.#broken.error;
      if (stdout?.readable) {
        const chunk = chunkOf(stdout);
        if (chunk) return { from: "output", chunk };
      }
      if (stderr?.readable) {
        const chunk = chunkOf(stderr);
        if (chunk) return { from: "errors", chunk };
      }
      // Without its pipes it never started, and the way it ended says why.
      if (this.#ended && !(stdout && stderr)) throw new Failure("broken", this.#ended.how);
      if (this.#ended && !stdout?.readable && !stderr?.readable) return this.#ended;
      await new Promise<void>((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.#wake = wake;
        signal.addEventListener("abort", wake, { once: true });
      });
    }
  }

  /** Asks everything that runs to end, and sees to it that it does. */
  stop(): void {
    if (this.#isStopping) return;
    this.#isStopping = true;
    if (this.#ended || !this.#signal("SIGTERM")) {
      this.#letGo();
      return;
    }
    const { stdin, stdout, stderr } = this.#child;
    stdin?.destroy();
    // Its output stays open meanwhile, because a program that says goodbye into a closed one is ended before it has tidied up.
    for (const output of [stdout, stderr]) output?.removeAllListeners("readable").resume();
    // This process can end meanwhile, and ends the program then.
    this.#child.unref();
    for (const output of [stdout, stderr]) {
      if (output && "unref" in output && typeof output.unref === "function") output.unref();
    }
    const begun = performance.now();
    const look = setInterval(() => {
      // The number belongs to the group for as long as one program is left in it.
      if (this.#signal(0)) {
        const time = performance.now() - begun;
        if (time >= GRACE) this.kill();
        // The system itself can hold on to a program, and nothing ends that.
        if (time < 2 * GRACE) return;
      }
      clearInterval(look);
      this.#letGo();
    }, 20);
    look.unref();
  }

  kill(): void {
    this.#signal("SIGKILL");
  }

  /** From now on its number can belong to somebody else. */
  #forget(): void {
    alive.delete(this);
    if (alive.size === 0) process.removeListener("exit", endAll);
  }

  /** Returns whether there was a program to send it to. */
  #signal(signal: NodeJS.Signals | 0): boolean {
    if (this.#child.pid === undefined) return false;
    try {
      return process.kill(-this.#child.pid, signal);
    } catch {
      return false;
    }
  }

  #letGo(): void {
    this.#forget();
    // Something out of reach can hold them open.
    this.#child.stdout?.destroy();
    this.#child.stderr?.destroy();
    this.#child.stdin?.destroy();
  }
}

function chunkOf(output: Readable): Uint8Array | null {
  const chunk: unknown = output.read();
  return chunk instanceof Uint8Array ? chunk : null;
}

function textOf(peer: string, output: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(output);
  } catch (error) {
    throw new Failure("broken", "its output is not text", { peer, attempts: 1, cause: error });
  }
}

function lastOf(output: Uint8Array): string {
  const words = new TextDecoder().decode(output).trim();
  return Array.from(words).slice(-LONGEST_REASON).join("");
}
