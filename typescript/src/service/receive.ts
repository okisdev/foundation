import { type Attempt, type CallOptions, call, checkCount, read } from "../call.ts";
import { Failure } from "../failure.ts";

export interface ReceiveOptions extends Pick<CallOptions, "within" | "signal"> {
  /** The largest body to accept, in bytes. */
  limit: number;
}

/**
 * Reads the body of a request, and stops at the limit or the deadline. Its failures are about the request, so {@link responseOf} tells them to the one who sent it.
 *
 * ```ts
 * const body = await receive(request, { limit: 64 * 1024, within: 10_000 });
 * ```
 */
export async function receive(
  request: Pick<Request, "headers" | "body">,
  { limit, within, signal }: ReceiveOptions,
): Promise<Uint8Array> {
  checkCount("limit", limit, 0);
  const { headers, body } = request;
  // One that is not a number is no lie worth a word. What arrives is counted anyway.
  if (Number(headers.get("content-length")) > limit) {
    void body?.cancel().catch(() => {});
    throw tooLarge(limit);
  }
  if (!body) return new Uint8Array();
  try {
    return await inTime("the request", { within, signal }, (attempt) => read(body, limit, attempt.signal));
  } catch (error) {
    const failure = Failure.from(error);
    if (failure.kind === "too_large") throw tooLarge(limit);
    // It names no peer, because the one who sent it is the one who hears this. Whatever broke while it was read, broke on the way here.
    const kind = failure.kind === "broken" ? "unavailable" : failure.kind;
    throw new Failure(kind, failure.reason, { cause: error });
  }
}

/** Reads the body as JSON. Check its shape before trusting it. */
export async function receiveJson(
  request: Pick<Request, "headers" | "body">,
  options: ReceiveOptions,
): Promise<unknown> {
  const body = await receive(request, options);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch (error) {
    throw new Failure("refused", "the body is not JSON", { cause: error });
  }
}

function tooLarge(limit: number): Failure {
  return new Failure("too_large", `the body is larger than ${limit} bytes`);
}

/** A call of the service itself. What the operation throws stays as it is, and names no peer that it did not name. */
export async function inTime<T>(
  name: string,
  options: Pick<CallOptions, "within" | "signal">,
  operation: (attempt: Attempt) => Promise<T>,
): Promise<T> {
  let thrown: { error: unknown } | undefined;
  try {
    return await call(name, options, async (attempt) => {
      try {
        return await operation(attempt);
      } catch (error) {
        if (!attempt.signal.aborted) thrown = { error };
        throw error;
      }
    });
  } catch (error) {
    throw thrown ? thrown.error : error;
  }
}
