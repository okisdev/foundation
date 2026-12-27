import { type CallOptions, call, checkCount, chunksOf, join, read } from "./call.ts";
import { aboutOf, Failure, kindOf, parseFailure, unreachable } from "./failure.ts";
import { checkQuiet, lines, type LinesOptions } from "./lines.ts";
import { isPlain } from "./plain.ts";

/** Enough for every character a reason can hold. */
const LONGEST_REFUSAL = 8 * 1024;
const LONGEST_WAIT_FOR_WORDS = 1000;

const LONGEST_OPENING = 2 ** 31 - 1;
const MOVED = new Set([301, 302, 303, 307, 308]);

/** What is sent, and what counts as an answer. */
export interface SendOptions extends Pick<CallOptions, "signal" | "pace"> {
  method?: string;
  headers?: ConstructorParameters<typeof Headers>[0];
  /** A stream is missing here, because it can be sent only once. */
  body?: string | Uint8Array<ArrayBuffer> | URLSearchParams | FormData | Blob;
  /** Statuses from 400 on that are answers and not failures, such as 404 for something that may not exist. */
  accept?: readonly number[];
  /** Whether an answer that names another address is followed, as it is when this is left out, or is a refusal. Refuse it when the request holds a secret, because the other address would get it too. */
  redirects?: "follow" | "refuse";
  /** Sends the request through something else than the global `fetch`, such as a service binding. */
  fetch?: (request: Request) => Promise<Response>;
}

export interface RequestOptions extends CallOptions, SendOptions {
  /** The largest answer to accept, in bytes. */
  limit: number;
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
  const { within, attempts, signal, pace, limit } = options;
  checkCount("limit", limit, 0);
  const target = new URL(url);
  const again = attempts === undefined ? {} : { attempts };
  return call(
    target.host,
    { within, signal, pace, ...again },
    async ({ number, signal: ends, remaining }) => {
      const response = await respond(target, options, remaining, ends);
      const { status, headers, body: stream } = response;
      const body = stream ? await reach(() => read(stream, limit, ends)) : new Uint8Array();
      const text = () => new TextDecoder().decode(body);
      return { status, headers, body, text, json: () => parse(target.host, number, text()) };
    },
  );
}

/**
 * Follows the lines of an answer that goes on for as long as somebody reads, such as a list of events. Leaving the loop hangs up.
 *
 * ```ts
 * for await (const line of requestLines("https://api.example.com/events", { quiet: 60_000, limit: 64 * 1024 })) console.log(line);
 * ```
 */
export async function* requestLines(
  url: string | URL,
  options: SendOptions & LinesOptions,
): AsyncGenerator<string, void> {
  const { quiet, limit } = options;
  const { host, body, signal, hangUp } = await open(url, quiet, options);
  try {
    if (body) yield* lines(body, { quiet, limit, signal });
  } catch (error) {
    throw Failure.from(error).by(host, 1);
  } finally {
    hangUp();
  }
}

/** An answer that is read after its call. */
interface Opened {
  host: string;
  body: ReadableStream<Uint8Array> | null;
  /** Ends when the caller goes away or hangs up. */
  signal: AbortSignal;
  hangUp: () => void;
}

/** Waits for an answer to begin, for as long as it may be silent. */
export async function open(url: string | URL, quiet: number, options: SendOptions): Promise<Opened> {
  checkQuiet(quiet);
  const target = new URL(url);
  const over = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, over.signal]) : over.signal;
  const hangUp = () => over.abort();
  const { signal: caller, pace } = options;
  const { host } = target;
  try {
    const within = Math.min(quiet, LONGEST_OPENING);
    // The signal of the attempt ends with it, and the answer goes on.
    const { body } = await call(host, { within, signal: caller, pace }, ({ remaining }) =>
      respond(target, options, remaining, signal),
    );
    return { host, body, signal, hangUp };
  } catch (error) {
    hangUp();
    throw error;
  }
}

/** Sends a request and waits for the status. One that is no answer is thrown. */
async function respond(
  target: URL,
  options: SendOptions,
  remaining: () => number,
  ends: AbortSignal,
): Promise<Response> {
  const { method, headers, body, accept = [], redirects = "follow", fetch: send = network } = options;
  const init: RequestInit = { signal: ends, redirect: redirects === "refuse" ? "manual" : "follow" };
  if (method !== undefined) init.method = method;
  if (headers !== undefined) init.headers = headers;
  if (body !== undefined) init.body = body;
  const response = await send(prepare(target, init));
  const { status } = response;
  if (redirects === "refuse" && (response.type === "opaqueredirect" || MOVED.has(status))) {
    void response.body?.cancel().catch(() => {});
    throw new Failure("refused", `it names another address, ${placeOf(response, target)}`);
  }
  if (status >= 400 && !accept.includes(status)) {
    throw await refusal(response, Math.min(LONGEST_WAIT_FOR_WORDS, remaining() / 2), ends);
  }
  return response;
}

/** What the system says about a mistake in here quotes it, and it can be a secret. */
function prepare(target: URL, init: RequestInit): Request {
  try {
    return new Request(target, init);
  } catch {
    throw new Failure("broken", "the address, the method, or a header of the request is not valid");
  }
}

/** A browser does not say where. The rest of the address can hold a secret. */
function placeOf(response: Response, target: URL): string {
  const place = response.headers.get("location");
  return place !== null && URL.canParse(place, target)
    ? new URL(place, target).host
    : "and does not say which";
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

async function refusal(response: Response, time: number, ends: AbortSignal): Promise<Failure> {
  const { status, statusText, headers, body } = response;
  const text = body ? new TextDecoder().decode(await firstWords(body, time, ends)).trim() : "";
  const told = failureIn(text);
  const words = told ? told.reason : text;
  const reason = [`${status} ${statusText}`.trim(), words].filter(Boolean).join(": ");
  const retryAfter = waitOf(headers.get("retry-after"));
  const details = retryAfter === undefined ? {} : { retryAfter };
  const code = { code: told?.code, with: told?.with, id: told?.id };
  return new Failure(kindOf(status), reason, { about: aboutOf(status), ...code, ...details });
}

/** The failure that a service of this package told, see `responseOf`. */
function failureIn(text: string): Failure | undefined {
  try {
    const answer: unknown = JSON.parse(text);
    return isPlain(answer) && "failure" in answer ? parseFailure(answer.failure) : undefined;
  } catch {
    return undefined;
  }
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
