import { expect, vi } from "vitest";

import { type CallOptions, Failure, read } from "../src/index.ts";
import {
  type ExpectedFailure,
  expectFailure,
  expectTook,
  only,
  onVirtualClock,
  outcome,
} from "./standard.ts";

/** What the other side of a call does, as a case of the standard describes it. */
export interface Peer {
  /** Whether its work ended with the call. */
  stopped: boolean;
  /** What it does on this attempt. The last step repeats. */
  step(attempt: number): Step;
}

export interface Step {
  after?: number;
  answer?: string;
  unavailable?: string;
  refuse?: string;
  refuseLength?: number;
  unavailableLength?: number;
  retryAfter?: number;
  hang?: boolean;
  stream?: { chunks: number; size: number; every: number };
}

export interface CallCase {
  within: number;
  attempts?: number;
  limit?: number;
  cancelAt?: number;
  peer: Step[];
  expect: Expect;
}

export interface Expect {
  answer?: string;
  failure?: ExpectedFailure;
  reasonLength?: number;
  attempts?: number;
  took?: [number, number];
  stopped?: boolean;
  leavesNothing?: boolean;
}

const STEP = [
  "after",
  "answer",
  "unavailable",
  "refuse",
  "refuseLength",
  "unavailableLength",
  "retryAfter",
  "hang",
  "stream",
];
const EXPECT = ["answer", "failure", "reasonLength", "attempts", "took", "stopped"];

/** Waits like a peer that notices when its caller hangs up. */
function wait(time: number, signal: AbortSignal, peer: Peer): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      peer.stopped = true;
      reject(signal.reason);
    };
    const finish = () => {
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const timer = Number.isFinite(time) ? setTimeout(finish, time) : undefined;
    signal.addEventListener("abort", stop, { once: true });
  });
}

export async function perform(
  step: Step,
  { signal }: { signal: AbortSignal },
  limit = 0,
  peer: Peer,
): Promise<string> {
  only(step, STEP);
  await wait(step.hang ? Infinity : (step.after ?? 0), signal, peer);
  if (step.stream) {
    const { chunks, size, every } = step.stream;
    const send = async function* () {
      let sent = 0;
      try {
        for (; sent < chunks; sent++) {
          await wait(every, signal, peer);
          yield new Uint8Array(size).fill(120);
        }
      } finally {
        peer.stopped = sent < chunks;
      }
    };
    return new TextDecoder().decode(await read(send(), limit, signal));
  }
  const { unavailable, unavailableLength, refuse, refuseLength, retryAfter } = step;
  if (unavailable) throw new Failure("unavailable", unavailable, retryAfter ? { retryAfter } : {});
  if (unavailableLength) throw new Failure("unavailable", "x".repeat(unavailableLength));
  if (refuseLength) throw new Failure("refused", "x".repeat(refuseLength));
  if (refuse) throw new Failure("refused", refuse);
  return step.answer!;
}

export const CALL_FIELDS: { case: readonly string[]; expect: readonly string[] } = {
  case: ["within", "attempts", "limit", "cancelAt", "peer"],
  expect: EXPECT,
};

/** Runs a case of `call.call` through anything that makes calls, and checks what the standard expects of it. */
export async function runCall(
  { within, attempts, cancelAt, peer: steps, expect: expected }: CallCase,
  start: (options: CallOptions, peer: Peer) => Promise<string>,
): Promise<void> {
  let tried = 0;
  const peer: Peer = {
    stopped: false,
    step: (attempt) => {
      tried = attempt;
      return steps[attempt - 1] ?? steps.at(-1)!;
    },
  };
  const caller = new AbortController();
  if (cancelAt !== undefined) setTimeout(() => caller.abort(), cancelAt);
  const options = { within, signal: caller.signal, ...(attempts === undefined ? {} : { attempts }) };
  const { value, error, took } = await onVirtualClock(outcome(start(options, peer)));
  expect(value).toBe(expected.answer);
  expectFailure(error, expected.failure);
  expectTook(took, expected.took);
  expect(tried).toBe(expected.attempts);
  if (error instanceof Failure) {
    expect(error.attempts).toBe(expected.attempts);
    expect(error.peer).toBe("peer");
  }
  if (expected.reasonLength) expect((error as Failure).reason).toHaveLength(expected.reasonLength);
  if (expected.stopped !== undefined) expect(peer.stopped).toBe(expected.stopped);
  expect(vi.getTimerCount()).toBe(0);
}
