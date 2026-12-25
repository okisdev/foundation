import { Failure, type Kind } from "../failure.ts";

/** What the one who asked hears about a failure. */
export interface Reply {
  status: number;
  /** Nothing when it is none of their business. Then it belongs into the log. */
  reason: string | null;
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
  const { reason, retryAfter } = failure;
  const status = statusOf(failure);
  const reply = { status, reason: TOLD.has(status) ? reason : null };
  if (retryAfter === undefined || (status !== 429 && status !== 503)) return reply;
  return { ...reply, retryAfter: Math.max(1, Math.ceil(retryAfter / 1000)) };
}

function statusOf({ kind, peer, about, raw }: Failure): number {
  if (kind === "cancelled") return OWN.cancelled;
  if (peer) return kind === "timeout" ? 504 : kind === "unavailable" ? 503 : 502;
  if (raw) return kind === "unavailable" ? 503 : 500;
  if (about === "denied") return 403;
  if (about === "busy") return 429;
  return OWN[kind];
}

/** The same as an HTTP response, with `{ "reason": … }` as its body. Log the error before, because it says more. */
export function responseOf(error: unknown): Response {
  const { status, reason, retryAfter } = replyOf(error);
  const headers = retryAfter === undefined ? {} : { "retry-after": String(retryAfter) };
  return Response.json({ reason }, { status, headers });
}
