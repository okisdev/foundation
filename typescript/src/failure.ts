import { isPlain } from "./plain.ts";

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

/** What belongs into a sentence for a person. */
export type Values = Readonly<Record<string, string | number>>;

/** What an app tells a person, without the words. It comes from {@link codes}. */
export interface Code {
  readonly code: string;
  readonly with?: Values | undefined;
}

/** A failure as data. Its JSON is the same in every implementation of the standard. */
export interface FailureData {
  readonly kind: Kind;
  /** The other side. */
  readonly peer: string;
  /** What the one who repairs the program needs to know. A person reads what {@link meaning} finds. */
  readonly reason: string;
  /** How often the call was tried. */
  readonly attempts: number;
  /** That a person was `denied`, or that the caller was too `busy` asking. */
  readonly about?: About | undefined;
  readonly code?: string | undefined;
  readonly with?: Values | undefined;
  /** The name under which the log of a service holds the whole of it. */
  readonly id?: string | undefined;
}

export type About = "denied" | "busy";

export interface FailureDetails {
  /** The other side, in words a person knows. A call fills it in. */
  peer?: string;
  /** How often the call was tried. */
  attempts?: number;
  /** The least time to wait before trying again, in milliseconds, when the peer named one. */
  retryAfter?: number;
  /** What a refusal or an outage is about: a person was `denied`, or the caller was too `busy` asking. */
  about?: About | undefined;
  /** What to tell a person, with the values `with` it. {@link codes} makes both. */
  code?: string | undefined;
  with?: Values | undefined;
  /** The name of its record in a log, when it has one. */
  id?: string | undefined;
  /** Says that its reason was written by the system or another package, and not for the one who asked a service. {@link Failure.from} says so. */
  raw?: boolean;
  cause?: unknown;
}

/** A failure that says who failed and why. */
export class Failure extends Error implements FailureData {
  override readonly name = "Failure";
  readonly kind: Kind;
  readonly peer: string;
  /** The peer's own words, cut at 2,000 characters. */
  readonly reason: string;
  readonly attempts: number;
  readonly retryAfter: number | undefined;
  readonly about: About | undefined;
  readonly code: string | undefined;
  readonly with: Values | undefined;
  readonly id: string | undefined;
  readonly raw: boolean;

  constructor(kind: Kind, reason: string, details: FailureDetails = {}) {
    const { peer = "", attempts = 0, retryAfter, about, code, id, raw = false, cause } = details;
    const cut =
      reason.length > LONGEST_REASON ? Array.from(reason).slice(0, LONGEST_REASON).join("") : reason;
    super(peer ? `${peer}: ${cut}` : cut, cause === undefined ? undefined : { cause });
    this.kind = kind;
    this.peer = peer;
    this.reason = cut;
    this.attempts = attempts;
    this.retryAfter = retryAfter !== undefined && retryAfter >= 0 ? retryAfter : undefined;
    this.about = about;
    this.code = code;
    this.with = code === undefined || !Object.keys(details.with ?? {}).length ? undefined : details.with;
    this.id = id;
    this.raw = raw;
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
    return new Failure(kind, reason, { about: aboutOf(statusOf(error)), raw: true, cause: error });
  }

  /** Names the peer, unless a call further in already did. */
  by(peer: string, attempts: number): Failure {
    return this.peer ? this : this.#but(this.reason, { peer, attempts });
  }

  /** The same failure, with more to say to the one who repairs the program. */
  because(reason: string): Failure {
    return this.#but(reason, {});
  }

  #but(reason: string, change: FailureDetails): Failure {
    const { peer, attempts, retryAfter, about, code, with: values, id, raw } = this;
    const cause = this.cause ?? this;
    const same = { peer, attempts, about, code, with: values, id, raw, cause };
    return new Failure(this.kind, reason, {
      ...same,
      ...(retryAfter !== undefined && { retryAfter }),
      ...change,
    });
  }

  toJSON(): FailureData {
    return dataOf(this);
  }
}

/** What crosses to other programs, and is shown. */
export function dataOf(failure: FailureData): FailureData {
  const { kind, peer, reason, attempts, about, code, with: values, id } = failure;
  return {
    kind,
    peer,
    reason,
    attempts,
    ...(about && { about }),
    ...(code !== undefined && { code }),
    ...(values && { with: values }),
    ...(id !== undefined && { id }),
  };
}

/** Whether a refusal over HTTP can pass by itself. */
export function kindOf(status: number): "unavailable" | "refused" {
  return status >= 500 || status === 408 || status === 425 || status === 429 ? "unavailable" : "refused";
}

/** The person has to sign in or may not see this, or somebody asked too often. */
export function aboutOf(status: number | undefined): About | undefined {
  return status === 401 || status === 403 ? "denied" : status === 429 ? "busy" : undefined;
}

/** Clients of HTTP services throw errors of their own that hold the status of the answer. */
function statusOf(error: unknown): number | undefined {
  if (!(error instanceof Error) || !("status" in error) || typeof error.status !== "number") return undefined;
  return error.status >= 400 && error.status < 600 ? error.status : undefined;
}

function kindOfStatus(error: unknown): Kind | undefined {
  const status = statusOf(error);
  return status === undefined ? undefined : kindOf(status);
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

/** The network was away. What it says about that is often in the cause. */
export function unreachable(error: unknown): Failure {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return new Failure("unavailable", wordsOf(cause), { raw: true, cause: error });
}

/** What was open broke off. It breaks in more ways than anyone has a name for. */
export function severed(error: unknown): Failure {
  const failure = Failure.from(error);
  return failure.kind === "broken" && !(error instanceof Failure) ? unreachable(error) : failure;
}

const KINDS: readonly Kind[] = ["timeout", "unavailable", "refused", "too_large", "broken", "cancelled"];

/** Reads the JSON of a failure that another program sent, or nothing when it is none. */
export function parseFailure(data: unknown): Failure | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const {
    kind,
    peer,
    reason,
    attempts,
    about,
    code,
    with: values,
    id,
  }: Record<string, unknown> = { ...data };
  if (typeof peer !== "string" || typeof reason !== "string" || typeof attempts !== "number")
    return undefined;
  const known = KINDS.find((one) => one === kind);
  return (
    known &&
    new Failure(known, reason, {
      peer,
      attempts,
      about: about === "denied" || about === "busy" ? about : undefined,
      ...parseCode(code, values),
      id: typeof id === "string" ? id : undefined,
    })
  );
}

export function parseCode(code: unknown, values: unknown): Code | undefined {
  if (typeof code !== "string") return undefined;
  const known = parseValues(values);
  return { code, ...(known && { with: known }) };
}

/** What a newer program says beside texts and numbers is left out. */
export function parseValues(values: unknown): Values | undefined {
  const entries = isPlain(values) && !Array.isArray(values) ? Object.entries(values) : [];
  const known = entries.filter(([, value]) => typeof value === "string" || typeof value === "number");
  return known.length > 0 ? Object.fromEntries(known) : undefined;
}
