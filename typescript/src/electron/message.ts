import { Failure, type Kind } from "../failure.ts";

/** The channel a page calls the app on. */
export const CALL = "foundation:call";
/** The channel on which it says that it does not wait any longer. */
export const CANCEL = "foundation:cancel";

/** What a page can ask the app to do. Each name has the input as its parameter and the answer as its result. */
export type Calls<C> = { [Name in keyof C]: (input: never) => unknown };
export type Input<Call> = Call extends (input: infer I) => unknown ? I : never;
export type Output<Call> = Call extends (input: never) => infer O ? Awaited<O> : never;

/** Electron keeps nothing of an error but its message, so a failure crosses as data. */
export type Reply =
  | { value: unknown }
  | {
      failure: {
        kind: Kind;
        peer: string;
        reason: string;
        attempts: number;
        retryAfter?: number;
        about?: "denied" | "busy";
      };
    };

export function pack(error: unknown): Reply {
  const failure = Failure.from(error);
  const { retryAfter, about } = failure;
  const rest = { ...(retryAfter === undefined ? {} : { retryAfter }), ...(about ? { about } : {}) };
  return { failure: { ...failure.toJSON(), ...rest } };
}

export function unpack(reply: Reply): unknown {
  if ("value" in reply) return reply.value;
  const { kind, reason, ...details } = reply.failure;
  throw new Failure(kind, reason, details);
}
