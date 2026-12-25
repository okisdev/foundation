import { checkTime, sleep } from "./call.ts";
import { Failure } from "./failure.ts";
import { equal, freeze } from "./plain.ts";

/**
 * What a person sees of something that takes time or can fail. Show it with {@link match}.
 *
 * Its JSON is the same in every implementation of the standard, so a service can send it to any client. Times are milliseconds since 1970.
 */
export type View<T> =
  | { state: "off"; reason: string }
  | { state: "loading"; until: number }
  | { state: "ready"; value: T }
  | { state: "stale"; value: T; reason: string }
  | { state: "failed"; reason: string };

/** Turned off, for this reason. */
export function off(reason: string): View<never> {
  return { state: "off", reason };
}

/** Turned on, with this long to load. */
export function on<T>(view: View<T>, until: number): View<T> {
  return view.state === "off" ? { state: "loading", until } : load(view, until);
}

/** Someone asks for the value. What is shown already stays, and so does an earlier end. */
export function load<T>(view: View<T>, until: number): View<T> {
  return view.state === "failed" ? { state: "loading", until } : view;
}

/** The answer arrives. A failure that says that this person may not see the value takes it away. */
export function settle<T>(view: View<T>, answer: { value: T } | { failure: Failure }): View<T> {
  if (view.state === "off") return view;
  if ("value" in answer) return { state: "ready", value: answer.value };
  const reason = answer.failure.message;
  const isShown = view.state === "ready" || view.state === "stale";
  if (isShown && answer.failure.about !== "denied") {
    return { state: "stale", value: view.value, reason };
  }
  return { state: "failed", reason };
}

/** Time passes. Loading that took too long becomes a failure. */
export function at<T>(view: View<T>, now: number): View<T> {
  const late = view.state === "loading" && now >= view.until;
  return late ? { state: "failed", reason: "no answer in time" } : view;
}

/** Reads a view that another program sent. `value` checks what is inside, and throws when it has another shape. */
export function parse<T>(data: unknown, value: (data: unknown) => T): View<T> {
  const { state, reason, until, value: inner } = fieldsOf(data);
  if (state === "loading" && typeof until === "number") return { state, until };
  if (state === "ready") return { state, value: value(inner) };
  if (typeof reason === "string") {
    if (state === "off" || state === "failed") return { state, reason };
    if (state === "stale") return { state, value: value(inner), reason };
  }
  throw new Failure("broken", "it is not a view");
}

function fieldsOf(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null ? { ...data } : {};
}

/** One function for each state. */
export type Handlers<T, R> = {
  [S in View<T>["state"]]: (view: Extract<View<T>, { state: S }>) => R;
};

/** Shows a view. It does not compile when a state is missing. */
export function match<T, R>(view: View<T>, handlers: Handlers<T, R>): R {
  switch (view.state) {
    case "off":
      return handlers.off(view);
    case "loading":
      return handlers.loading(view);
    case "ready":
      return handlers.ready(view);
    case "stale":
      return handlers.stale(view);
    case "failed":
      return handlers.failed(view);
  }
}

/** A value with its number. The number means nothing but "another one". */
export interface Numbered<T> {
  /** What to ask with next time. */
  readonly number: number;
  readonly value: T;
}

/**
 * A value that changes, for a window or a client in another program to follow.
 *
 * A follower asks with the number it has seen last, again and again, and never misses what is true now. The value cannot be changed in place, because nobody would hear of it.
 */
export class Latest<T> {
  #now: Numbered<T>;
  /** Ends when the value changes. */
  #news = new AbortController();

  constructor(value: T) {
    // This leaves room to count on, because numbers are exact up to 53 bits.
    this.#now = freeze({ number: Math.floor(Math.random() * 2 ** 52), value });
  }

  /** Reads an answer that another program sent. `value` checks what is inside, and throws when it has another shape. */
  static parse<T>(data: unknown, value: (data: unknown) => T): Numbered<T> {
    const { number, value: inner } = fieldsOf(data);
    if (typeof number !== "number") throw new Failure("broken", "it has no number");
    return { number, value: value(inner) };
  }

  get value(): T {
    return this.#now.value;
  }

  /** Changes the value. An equal one is no news. */
  set(value: T): void {
    if (equal(value, this.#now.value)) return;
    this.#now = freeze({ number: this.#now.number + 1, value });
    this.#news.abort();
    this.#news = new AbortController();
  }

  /** The newest value: at once when it is not the one that was `seen`, and otherwise when it changes, after `within` milliseconds, or when the signal ends. */
  async after(
    seen: number | undefined,
    { within, signal }: { within: number; signal?: AbortSignal },
  ): Promise<Numbered<T>> {
    checkTime("within", within);
    if (this.#now.number === seen) {
      const news = this.#news.signal;
      await sleep(within, signal ? AbortSignal.any([signal, news]) : news);
    }
    return this.#now;
  }
}
