import { Failure, type FailureData, type Kind } from "../failure.ts";
import { log, placeOf } from "../log.ts";

/** What the one who asked hears about a failure. */
export interface Reply {
  status: number;
  /** Without a reason when that is none of their business. Then it is in the log, under the `id` that it has here. */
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
  const reply = { status, failure: toldOf(failure, status, () => idOf(error, failure)) };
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

/** Errors that are in the log already, so that telling one twice records it once. */
const named = new WeakMap<object, string>();

function idOf(error: unknown, failure: Failure): string {
  const known = typeof error === "object" && error !== null ? named.get(error) : undefined;
  if (known !== undefined) return known;
  const id = failure.id ?? newID();
  if (typeof error === "object" && error !== null) named.set(error, id);
  const details = { private: placeOf(error), failure: { ...failure.toJSON(), id } };
  const canPass = failure.kind === "timeout" || failure.kind === "unavailable";
  log[canPass ? "warning" : "error"]("service", "somebody was told less than this", details);
  return id;
}

/** Without the letters that look or sound like others. */
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";

function newID(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (byte) => LETTERS[byte % LETTERS.length]).join("");
}

function toldOf(failure: Failure, status: number, name: () => string): FailureData {
  if (TOLD.has(status)) return failure.toJSON();
  const { kind, peer, raw, code } = failure;
  const id = kind === "cancelled" ? undefined : name();
  if (!peer && !raw) return new Failure(kind, "", { code, with: failure.with, id }).toJSON();
  const isPlain = kind === "unavailable" || kind === "cancelled" || (kind === "timeout" && peer !== "");
  return new Failure(isPlain ? kind : "broken", "", { id }).toJSON();
}

function statusOf({ kind, peer, about, raw }: Failure): number {
  if (kind === "cancelled") return OWN.cancelled;
  if (peer) return kind === "timeout" ? 504 : kind === "unavailable" ? 503 : 502;
  if (raw) return kind === "unavailable" ? 503 : 500;
  if (about === "denied") return 403;
  if (about === "busy") return 429;
  return OWN[kind];
}

/** The same as an HTTP response, with `{ "failure": … }` as its body, which `request` reads at the other end. When it says less than the error, the log says the rest. */
export function responseOf(error: unknown): Response {
  const { status, failure, retryAfter } = replyOf(error);
  const headers = retryAfter === undefined ? {} : { "retry-after": String(retryAfter) };
  return Response.json({ failure }, { status, headers });
}
