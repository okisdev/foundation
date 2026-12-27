import { Failure, type FailureData, type Kind } from "../failure.ts";

/** What the one who asked hears about a failure. */
export interface Reply {
  status: number;
  /** Without a reason when that is none of their business. Then it belongs into the log. */
  failure: FailureData;
  /** When to come again, in seconds. */
  retryAfter?: number;
}

const OWN: Readonly<Record<Kind, number>> = {
  refused: 400,
  timeout: 408,
  too_large: 413,
  unavailable: 503,
  cancelled: 499,
  broken: 500,
};
/** What they did, they may know. */
const TOLD = new Set([400, 403, 408, 413, 429]);

/** Turns anything that was thrown into what the one who asked hears. A failure that names a peer is one of that peer, and not of the request, and so is an error that nobody made a failure for others to read. */
export function replyOf(error: unknown): Reply {
  const failure = Failure.from(error);
  const { retryAfter } = failure;
  const status = statusOf(failure);
  const reply = { status, failure: toldOf(failure, status) };
  if (retryAfter === undefined || (status !== 429 && status !== 503)) return reply;
  return { ...reply, retryAfter: Math.max(1, Math.ceil(retryAfter / 1000)) };
}

/**
 * What is left of a failure for the one who asked. Give it to a view that leaves the service.
 *
 * ```ts
 * shown = view.settle(shown, { failure: told(error) });
 * ```
 */
export function told(error: unknown): FailureData {
  return replyOf(error).failure;
}

function toldOf(failure: Failure, status: number): FailureData {
  if (TOLD.has(status)) return failure.toJSON();
  const { kind, peer, raw, code } = failure;
  if (!peer && !raw) return new Failure(kind, "", { code, with: failure.with }).toJSON();
  const isPlain = kind === "unavailable" || kind === "cancelled" || (kind === "timeout" && peer !== "");
  return new Failure(isPlain ? kind : "broken", "").toJSON();
}

function statusOf({ kind, peer, about, raw }: Failure): number {
  if (kind === "cancelled") return OWN.cancelled;
  if (peer) return kind === "timeout" ? 504 : kind === "unavailable" ? 503 : 502;
  if (raw) return kind === "unavailable" ? 503 : 500;
  if (about === "denied") return 403;
  if (about === "busy") return 429;
  return OWN[kind];
}

/** The same as an HTTP response, with `{ "failure": … }` as its body, which `request` reads at the other end. Log the error before, because it says more. */
export function responseOf(error: unknown): Response {
  const { status, failure, retryAfter } = replyOf(error);
  const headers = retryAfter === undefined ? {} : { "retry-after": String(retryAfter) };
  return Response.json({ failure }, { status, headers });
}
