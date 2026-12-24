// oxlint-disable-next-line no-restricted-imports -- this is the way through
import { type ChildProcess, spawn } from "node:child_process";
import { basename } from "node:path";

import { type CallOptions, call, checkCount, read } from "../call.ts";
import { Failure, LONGEST_REASON } from "../failure.ts";

/** What every program needs to start, and none of it a secret. */
const BASICS = ["PATH", "HOME", "USER", "LANG", "TMPDIR"];
/** Enough for every character a reason can hold. */
const LAST_WORDS = 8 * 1024;

export interface ProgramOptions extends Omit<CallOptions, "attempts"> {
  /** The largest output to accept, in bytes. */
  limit: number;
  /** Variables of this process to pass on, by name. */
  grants?: readonly string[];
  /** Variables to give the program. */
  variables?: Readonly<Record<string, string>>;
  /** The folder to run in, instead of the current one. */
  directory?: string;
}

/** What a program printed. */
export interface Output {
  stdout: Uint8Array;
  /** The output as text, without the line break at its end. Output that is no text is a `broken` failure. */
  text: () => string;
}

/**
 * Runs a child process to its end. It is a call, and it gets only the variables it was given.
 *
 * Whatever it started ends with it, except for a program that moves into a process group of its own. A status other than zero is a refusal with its error output as the reason.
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
  const { within, signal, limit, grants = [], variables, directory } = options;
  checkCount("limit", limit, 0);
  const env: Record<string, string> = {};
  for (const name of [...BASICS, ...grants]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, variables);
  const name = basename(path);
  return call(name, { within, signal }, async (attempt) => {
    const child = spawn(path, args, {
      cwd: directory,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own group, so that everything it starts can be ended with it.
      detached: true,
    });
    const ended = exit(child);
    let over = false;
    const end = () => {
      if (!over) endGroup(child);
      over = true;
    };
    const cut = () => {
      end();
      // Something out of reach can hold them open.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    attempt.signal.addEventListener("abort", cut, { once: true });
    process.once("exit", end);
    try {
      // Without its pipes it never started, and the way it ended says why.
      if (!child.stdout || !child.stderr) throw new Failure("broken", await ended);
      const [how, stdout, words] = await Promise.all([
        // Programs it left behind still hold its output open.
        ended.finally(end),
        read(child.stdout, limit, attempt.signal),
        lastWords(child.stderr),
      ]);
      if (how !== "status 0") {
        throw new Failure("refused", words || lastOf(stdout) || `it ended with ${how}`);
      }
      return { stdout, text: () => textOf(name, stdout).replace(/[\r\n]+$/, "") };
    } finally {
      attempt.signal.removeEventListener("abort", cut);
      process.removeListener("exit", end);
      cut();
    }
  });
}

function textOf(peer: string, output: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(output);
  } catch (error) {
    throw new Failure("broken", "its output is not text", { peer, attempts: 1, cause: error });
  }
}

function exit(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (status, signal) => resolve(signal ? `signal ${signal}` : `status ${status}`));
  });
}

function endGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Nothing of the group is left.
  }
}

/** Reads to the end and keeps only the last part, where a program says why it gave up. */
async function lastWords(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let kept = Buffer.alloc(0);
  for await (const chunk of stream) {
    kept = Buffer.concat([kept, chunk]).subarray(-LAST_WORDS);
  }
  return lastOf(kept);
}

function lastOf(output: Uint8Array): string {
  const words = new TextDecoder().decode(output.subarray(-LAST_WORDS)).trim();
  return Array.from(words).slice(-LONGEST_REASON).join("");
}
