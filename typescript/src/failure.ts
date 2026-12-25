/** What went wrong, as one of six kinds that every implementation of the standard shares. Only `unavailable` can pass by itself. */
export type Kind = "timeout" | "unavailable" | "refused" | "too_large" | "broken" | "cancelled";

export const LONGEST_REASON = 2000;

const PASSING = new Set([
  "EADDRNOTAVAIL",
  "EAGAIN",
  "EAI_AGAIN",
  "EBUSY",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "EMFILE",
  "ENETDOWN",
  "ENETUNREACH",
  "ENFILE",
  "ENOSPC",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
]);
/** What a signal of the platform throws when it ends. */
const ENDED = new Map<string, Kind>([
  ["AbortError", "cancelled"],
  ["TimeoutError", "timeout"],
]);
const FINAL = new Set(["EACCES", "EINVAL", "EISDIR", "ENOENT", "ENOTDIR", "EPERM", "EROFS"]);

export interface FailureDetails {
  /** The other side, in words a person knows. A call fills it in. */
  peer?: string;
  /** How often the call was tried. */
  attempts?: number;
  /** The least time to wait before trying again, in milliseconds, when the peer named one. */
  retryAfter?: number;
  cause?: unknown;
}

/** A failure that says who failed and why. */
export class Failure extends Error {
  override readonly name = "Failure";
  readonly kind: Kind;
  readonly peer: string;
  /** The peer's own words, cut at 2,000 characters. */
  readonly reason: string;
  readonly attempts: number;
  readonly retryAfter: number | undefined;

  constructor(kind: Kind, reason: string, details: FailureDetails = {}) {
    const { peer = "", attempts = 0, retryAfter, cause } = details;
    const cut =
      reason.length > LONGEST_REASON ? Array.from(reason).slice(0, LONGEST_REASON).join("") : reason;
    super(peer ? `${peer}: ${cut}` : cut, cause === undefined ? undefined : { cause });
    this.kind = kind;
    this.peer = peer;
    this.reason = cut;
    this.attempts = attempts;
    this.retryAfter = retryAfter !== undefined && retryAfter >= 0 ? retryAfter : undefined;
  }

  /** Turns anything that was thrown into a failure. What nobody expected is `broken` and keeps its cause. */
  static from(error: unknown): Failure {
    if (error instanceof Failure) return error;
    const reason = wordsOf(error);
    const code = codeOf(error);
    const name = error instanceof Error ? error.name : "";
    const kind =
      ENDED.get(name) ??
      (PASSING.has(code) ? "unavailable" : FINAL.has(code) ? "refused" : (kindOfStatus(error) ?? "broken"));
    return new Failure(kind, reason, { cause: error });
  }

  /** Names the peer, unless a call further in already did. */
  by(peer: string, attempts: number): Failure {
    if (this.peer) return this;
    const details = { peer, attempts, cause: this.cause ?? this };
    const { retryAfter } = this;
    return new Failure(
      this.kind,
      this.reason,
      retryAfter === undefined ? details : { ...details, retryAfter },
    );
  }

  toJSON(): { kind: Kind; peer: string; reason: string; attempts: number } {
    return { kind: this.kind, peer: this.peer, reason: this.reason, attempts: this.attempts };
  }
}

/** Whether a refusal over HTTP can pass by itself. */
export function kindOf(status: number): "unavailable" | "refused" {
  return status >= 500 || status === 408 || status === 425 || status === 429 ? "unavailable" : "refused";
}

/** Clients of HTTP services throw errors of their own that hold the status of the answer. */
function kindOfStatus(error: unknown): Kind | undefined {
  if (!(error instanceof Error) || !("status" in error) || typeof error.status !== "number") return undefined;
  return error.status >= 400 && error.status < 600 ? kindOf(error.status) : undefined;
}

function codeOf(error: unknown): string {
  if (typeof error !== "object" || error === null) return "";
  if ("code" in error && typeof error.code === "string") return error.code;
  return "cause" in error ? codeOf(error.cause) : "";
}

/** What an error says. Some of the platform say nothing themselves and hold others that do. */
export function wordsOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (error.message) return error.message;
  const [first] = error instanceof AggregateError ? (error.errors as unknown[]) : [];
  return (first === undefined ? "" : wordsOf(first)) || codeOf(error) || error.name;
}
