/**
 * Calls from a page to its app.
 *
 * @module
 */
import { type CallOptions, call } from "../call.ts";
import { type Calls, type Input, type Output, unpack } from "./message.ts";
import type { Bridge } from "./preload.ts";

/** Everything a call takes, and the input when it has one. */
export type AppCallOptions<I> = CallOptions & (undefined extends I ? { input?: I } : { input: I });

/** Makes one call to the app. It answers, or throws a `Failure`, by its deadline. */
export type App<C> = <Name extends keyof C & string>(
  name: Name,
  options: AppCallOptions<Input<C[Name]>>,
) => Promise<Output<C[Name]>>;

let last = 0;

/**
 * The app, as its page sees it. What the preload script exposed is the way there.
 *
 * ```ts
 * const app = connect<AppCalls>(window.app);
 * const notes = await app("notes.list", { within: 2000 });
 * ```
 */
export function connect<C extends Calls<C>>(bridge: Bridge): App<C> {
  return (name, options) =>
    call(name, options, async ({ signal, remaining }) => {
      // Another page, or this one before it was loaded again, has another origin of time.
      const id = `${performance.timeOrigin}-${++last}`;
      const cancel = () => bridge.cancel(id);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const reply = await bridge.call(id, name, options.input, Date.now() + remaining());
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the app is part of the same program and is typed by the same calls
        return unpack(reply) as Output<C[typeof name]>;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    });
}
