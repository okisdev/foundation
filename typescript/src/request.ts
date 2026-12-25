import { type CallOptions, call, checkCount, chunksOf, join, read } from "./call.ts";
import { Failure, kindOf, wordsOf } from "./failure.ts";

/** Enough for every character a reason can hold. */
const LONGEST_REFUSAL = 8 * 1024;
const LONGEST_WAIT_FOR_WORDS = 1000;

export interface RequestOptions extends CallOptions {
  /** The largest answer to accept, in bytes. */
  limit: number;
  method?: string;
  headers?: HeadersInit;
  /** A stream is missing here, because it can be sent only once. */
  body?: string | Uint8Array<ArrayBuffer> | URLSearchParams | FormData | Blob;
  /** Statuses from 400 on that are answers and not failures, such as 404 for something that may not exist. */
  accept?: readonly number[];
  /** Sends the request through something else than the global `fetch`, such as a service binding. */
  fetch?: (request: Request) => Promise<Response>;
}

export interface Answer {
  status: number;
  headers: Headers;
  body: Uint8Array;
  text: () => string;
  /** The body as JSON. Check its shape before trusting it. */
  json: () => unknown;
}

/**
 * Makes one HTTP request. The deadline covers the body too, and a status from 400 on is a {@link Failure} with the body as its reason.
 *
 * ```ts
 * const answer = await request("https://api.example.com/users/1", { within: 5000, limit: 100_000, attempts: 3 });
 * ```
 */
export async function request(url: string | URL, options: RequestOptions): Promise<Answer> {
  const { within, attempts, signal, limit, accept = [], fetch: send = network, ...init } = options;
  checkCount("limit", limit, 0);
  const target = new URL(url);
  const again = attempts === undefined ? {} : { attempts };
  return call(target.host, { within, signal, ...again }, async ({ number, signal: ends, remaining }) => {
    const response = await send(new Request(target, { ...init, signal: ends }));
    const { status, headers } = response;
    if (status >= 400 && !accept.includes(status)) {
      throw await refusal(response, Math.min(LONGEST_WAIT_FOR_WORDS, remaining() / 2), ends);
    }
    const { body: stream } = response;
    const body = stream ? await reach(() => read(stream, limit, ends)) : new Uint8Array();
    const text = () => new TextDecoder().decode(body);
    return { status, headers, body, text, json: () => parse(target.host, number, text()) };
  });
}

async function network(prepared: Request): Promise<Response> {
  // oxlint-disable-next-line no-restricted-globals -- this is the way through
  return reach(() => fetch(prepared));
}

/** Everything the network throws can pass, although a browser reports it like a mistake in the program. */
async function reach<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    throw error instanceof Failure ? error : unreachable(error);
  }
}

/** The network was away. What it says about that is often in the cause. */
export function unreachable(error: unknown): Failure {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return new Failure("unavailable", wordsOf(cause), { cause: error });
}

async function refusal(response: Response, time: number, ends: AbortSignal): Promise<Failure> {
  const { status, statusText, headers, body } = response;
  const words = body ? new TextDecoder().decode(await firstWords(body, time, ends)).trim() : "";
  const reason = [`${status} ${statusText}`.trim(), words].filter(Boolean).join(": ");
  const retryAfter = waitOf(headers.get("retry-after"));
  const details = retryAfter === undefined ? {} : { retryAfter };
  return new Failure(kindOf(status), reason, details);
}

/** Reads what a refusal says, and settles for what has arrived when it is long, slow, or cut off. */
async function firstWords(
  body: ReadableStream<Uint8Array>,
  time: number,
  ends: AbortSignal,
): Promise<Uint8Array> {
  const enough = new AbortController();
  const timer = setTimeout(() => enough.abort(), time);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of chunksOf(body, AbortSignal.any([ends, enough.signal]))) {
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size >= LONGEST_REFUSAL) break;
    }
  } catch {
    // The status is the answer. Words that never came do not change it.
  } finally {
    clearTimeout(timer);
  }
  return join(chunks, size);
}

/** `Retry-After` holds seconds or a date. */
function waitOf(header: string | null): number | undefined {
  if (header === null) return undefined;
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isNaN(wait) ? undefined : Math.max(0, wait);
}

function parse(peer: string, attempts: number, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Failure("broken", "the answer is not JSON", { peer, attempts, cause: error });
  }
}
