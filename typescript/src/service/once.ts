import { type CallOptions, call, checkCount, checkTime } from "../call.ts";
import { Failure } from "../failure.ts";
import { inTime } from "./receive.ts";
import { makeRoom } from "./tries.ts";

/** What is known about a request that has a name. */
export interface Note {
  /** Tells this one apart from an earlier one with the same name. */
  id: string;
  /** The digest of what was asked for. */
  content: string;
  /** Until when it counts, in milliseconds since 1970. */
  until: number;
  /** The answer as JSON, or `null` while somebody works on it. */
  answer: string | null;
}

/** Where they are kept, such as a table that every process of the service shares. */
export interface Notes {
  /** Keeps the note when there is none with this name, or only one whose time is over. Answers the one that is in its way. One step, that no other can come between. */
  begin(name: string, note: Note, now: number): Promise<Note | undefined>;
  /** Replaces the note, or removes it with `null`, only when the one with this name still has the same `id`. */
  end(name: string, id: string, note: Note | null): Promise<void>;
}

export interface OnceOptions extends Pick<CallOptions, "signal"> {
  /** How the sender names the request, together with who sent it. Another sender can use the same name. */
  name: string;
  /** What was asked for, as it arrived. */
  content: Uint8Array | string;
  /** How long the work may take, in milliseconds. When its program dies, a repeat does it after that. */
  within: number;
  /** How long a repeat gets the same answer, in milliseconds. */
  keeps: number;
}

/**
 * Does the work for a request once. A repeat gets the first answer, which has to be JSON.
 *
 * ```ts
 * const name = `${account}/${request.headers.get("idempotency-key")}`;
 * const order = await once(notes, { name, content: body, within: 30_000, keeps: 86_400_000 }, () => place(body));
 * ```
 */
export async function once<T>(
  notes: Notes,
  { name, content, within, keeps, signal }: OnceOptions,
  work: (asked: { signal: AbortSignal }) => Promise<T>,
): Promise<T> {
  checkTime("within", within);
  checkCount("keeps", keeps);
  const digest = await digestOf(content);
  const now = Date.now();
  const note = {
    id: crypto.randomUUID(),
    content: digest,
    until: now + within,
    answer: null,
  };
  const keep = <R>(step: () => Promise<R>) => call("the notes", { within }, step);
  const before = await keep(() => notes.begin(name, note, now));
  if (before) return JSON.parse(answerOf(before, note.content, now));
  const finish = (answer: T) => {
    const text = JSON.stringify(answer ?? null);
    return keep(() => notes.end(name, note.id, { ...note, until: Date.now() + keeps, answer: text }));
  };
  // Nothing was done. When this cannot be written down, a repeat waits until the time is over.
  const forget = () => keep(() => notes.end(name, note.id, null)).catch(() => {});

  let working: Promise<T> | undefined;
  let isCutOff = true;
  let answer: T;
  try {
    const left = Math.max(0, note.until - Date.now());
    answer = await inTime("the work", { within: left, signal }, async (attempt) => {
      working = work({ signal: attempt.signal });
      try {
        return await working;
      } finally {
        isCutOff = attempt.signal.aborted;
      }
    });
  } catch (error) {
    // Work that ignores its signal goes on, and nobody knows what it will have done. It says so at its end, or a repeat waits for the time.
    if (working && isCutOff) working.then(finish, forget).catch(() => {});
    else await forget();
    throw error;
  }
  await finish(answer);
  return answer;
}

/** What a repeat gets, as JSON. */
function answerOf(before: Note, content: string, now: number): string {
  if (before.content !== content) {
    throw new Failure("refused", "a request with this name and another content came before");
  }
  if (before.answer === null) {
    const retryAfter = Math.max(1, before.until - now);
    throw new Failure("unavailable", "the same request is under way", { retryAfter });
  }
  return before.answer;
}

async function digestOf(content: Uint8Array | string): Promise<string> {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Keeps them in the memory of this process, which forgets them when it ends. It has room for this many. */
export function memoryNotes(room: number): Notes {
  checkCount("room", room);
  const held = new Map<string, Note>();
  return {
    begin: async (name, note, now) => {
      const before = held.get(name);
      if (before && before.until > now) return before;
      if (!before) makeRoom(held, room, now, name);
      held.set(name, note);
      return undefined;
    },
    end: async (name, id, note) => {
      if (held.get(name)?.id !== id) return;
      if (note) held.set(name, note);
      else held.delete(name);
    },
  };
}
