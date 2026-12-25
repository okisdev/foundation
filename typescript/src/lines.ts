import { alarm, type CallOptions, checkCount, checkTime, chunksOf, join } from "./call.ts";
import { Failure, severed } from "./failure.ts";

export interface LinesOptions extends Pick<CallOptions, "signal"> {
  /** The longest it may say nothing while somebody waits for more, in milliseconds. With `Infinity`, only its reader ends it. */
  quiet: number;
  /** The longest line, in bytes. */
  limit: number;
}

/**
 * Reads something that arrives in pieces, line by line, for as long as somebody reads. Leaving the loop tells the sender.
 *
 * The sender waits while nobody takes its lines, as far as the stream lets it. Bytes that are no text are replaced.
 */
export async function* lines(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  { quiet, limit, signal }: LinesOptions,
): AsyncGenerator<string, void> {
  checkCount("limit", limit, 0);
  const partial = new Partial(limit);
  for await (const chunk of pieces(stream, quiet, signal)) yield* partial.lines(chunk);
  yield* partial.rest();
}

/** The pieces of a stream, until it is silent for too long. */
export async function* pieces(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  quiet: number,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void> {
  checkQuiet(quiet);
  const over = new AbortController();
  const leave = () => over.abort(new Failure("cancelled", "the caller went away"));
  if (signal?.aborted) leave();
  signal?.addEventListener("abort", leave, { once: true });
  const chunks = chunksOf(stream, over.signal);
  try {
    for (;;) {
      const stopTimer = whenSilent(quiet, (failure) => over.abort(failure));
      const next = await chunks.next().finally(stopTimer);
      if (next.done) return;
      yield next.value;
    }
  } catch (error) {
    throw severed(error);
  } finally {
    signal?.removeEventListener("abort", leave);
    await chunks.return();
  }
}

export function checkQuiet(quiet: number): void {
  if (quiet !== Infinity) checkTime("quiet", quiet);
}

/** Calls `then` once the silence is too long, until the returned function is called. */
export function whenSilent(quiet: number, then: (failure: Failure) => void): () => void {
  if (quiet === Infinity) return () => {};
  return alarm(quiet, () => then(new Failure("timeout", `it was silent for ${quiet} ms`)));
}

/** What is not a whole line yet. */
export class Partial {
  readonly #limit: number;
  readonly #name: string;
  #kept: Uint8Array[] = [];
  #size = 0;

  constructor(limit: number, name = "line") {
    this.#limit = limit;
    this.#name = name;
  }

  *lines(chunk: Uint8Array): Generator<string, void> {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      if (end < 0) {
        // A copy, because its sender may use the same memory for the next one.
        this.#keep(new Uint8Array(chunk.subarray(start)));
        return;
      }
      this.#keep(chunk.subarray(start, end));
      yield this.#take();
      start = end + 1;
    }
  }

  /** What is left in the end without a line break. */
  *rest(): Generator<string, void> {
    if (this.#size > 0) yield this.#take();
  }

  #keep(part: Uint8Array): void {
    if (part.byteLength === 0) return;
    this.#kept.push(part);
    this.#size += part.byteLength;
    // One more can be the first half of a line break.
    const isHalf = part.at(-1) === 13;
    if (this.#size - (isHalf ? 1 : 0) > this.#limit) throw tooLarge(this.#name, this.#limit);
  }

  #take(): string {
    const line = join(this.#kept, this.#size);
    this.#kept = [];
    this.#size = 0;
    const end = line.at(-1) === 13 ? -1 : undefined;
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(line.subarray(0, end));
  }
}

export function tooLarge(what: string, limit: number): Failure {
  return new Failure("too_large", `the ${what} is larger than ${limit} bytes`);
}
