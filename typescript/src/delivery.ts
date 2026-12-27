import { backoff } from "./backoff.ts";
import { call, checkCount, checkTime } from "./call.ts";
import { Failure, parseFailure } from "./failure.ts";
import { log } from "./log.ts";
import { isPlain } from "./plain.ts";
import { type Format, openStore, type Slot, type Store } from "./state.ts";

const FIRST_WAIT = 1000;
const LONGEST_WAIT = 3_600_000;
/** The longest wait that a peer can name. */
const DAY = 86_400_000;

/** Something that has to arrive. Its times are milliseconds since 1970, because they outlive the program. */
export interface Item<T> {
  /** The same for every try, so that the other side can tell a repeat. */
  readonly id: string;
  readonly value: T;
  /** When it was added, or tried again by hand. */
  readonly since: number;
  /** When the next try may begin. */
  readonly at: number;
  /** How many tries have begun. */
  readonly tries: number;
  /** Why the last try failed. */
  readonly failure: Failure | null;
  /** Nobody tries it any more. It stays until somebody does something about it. */
  readonly lost: boolean;
}

/** A new item, for a place in a database, where it is saved in the same transaction as what caused it. */
export function item<T>(value: T, id: string = newID()): Item<T> {
  const now = Date.now();
  return { id, value, since: now, at: now, tries: 0, failure: null, lost: false };
}

const part = (): string => Math.floor(Math.random() * 2 ** 52).toString(36);

/** A phone has no `crypto`, and an id is no secret. */
function newID(): string {
  const { crypto } = globalThis as { crypto?: Partial<Crypto> };
  return crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${part()}-${part()}`;
}

/** Where items wait, such as a table. {@link openOutbox} is one in a stored value. */
export interface Outgoing<T> {
  /** The item that is not lost and has the least `at`. */
  first(): Promise<Item<T> | undefined>;
  /**
   * Puts `next` in the place of the item with its id, only when that one still has `tries` tries and is not lost, and answers whether it did. In a database that is one statement: `update … where id = ? and tries = ? and not lost`.
   *
   * With `null`, the item is removed.
   */
  change(id: string, tries: number, next: Item<T> | null): Promise<boolean>;
}

export interface DeliverOptions {
  /** The other side, in words a person knows. Failures name it. */
  peer: string;
  /** How long one try may take, in milliseconds. */
  within: number;
  /** How long an item is tried in all, in milliseconds. After that it is lost. */
  lasts: number;
  /** Ends the pass after the try that is under way, which is cut off. */
  signal?: AbortSignal;
}

/** What a try gets. */
export interface Try {
  /** Send it along, so that the other side does it once. */
  id: string;
  signal: AbortSignal;
}

/**
 * Makes one pass over what is due, one item after another, and settles each one right after its try. `send` has to throw when the item did not arrive.
 *
 * It answers how long nothing is due, in milliseconds, or `undefined` when nothing waits. Several programs can do this over one place at the same time.
 *
 * ```ts
 * const next = await deliver(outbox, { peer: "Example", within: 10_000, lasts: 86_400_000 }, async (message, { id, signal }) => {
 *   const headers = { "idempotency-key": id };
 *   await request(url, { method: "POST", body: JSON.stringify(message), headers, within: 10_000, limit: 10_000, signal });
 * });
 * ```
 */
export async function deliver<T>(
  place: Outgoing<T>,
  { peer, within, lasts, signal }: DeliverOptions,
  send: (value: T, attempt: Try) => Promise<unknown>,
): Promise<number | undefined> {
  checkTime("within", within);
  checkCount("lasts", lasts, 0);
  while (!signal?.aborted) {
    const found = await place.first();
    if (!found) return undefined;
    const now = Date.now();
    const isOver = now - found.since >= lasts;
    // A clock that was set back lets nothing wait longer than it ever should.
    const wait = found.at - now;
    if (wait > 0 && wait <= DAY + within) return wait;
    if (isOver && found.tries > 0 && !found.failure) {
      const failure = new Failure("broken", "its program ended in the middle of the try", {
        peer,
        attempts: 1,
      });
      if (await place.change(found.id, found.tries, { ...found, failure, lost: true })) {
        recordLoss(found.id, found.tries, failure);
      }
      continue;
    }
    const tries = found.tries + 1;
    // Written down first. When this program dies now, somebody else goes on after that.
    const begun = { ...found, tries, at: now + within + pauseAfter(tries), failure: null };
    if (!(await place.change(found.id, found.tries, begun))) continue;
    const { id, value } = found;
    const next = await call(peer, { within, signal }, (attempt) =>
      send(value, { id, signal: attempt.signal }),
    ).then(
      () => null,
      (error: unknown): Item<T> => {
        const failure = Failure.from(error);
        const ended = Date.now();
        const at = ended + Math.max(pauseAfter(tries), Math.min(failure.retryAfter ?? 0, DAY));
        const isFinal = failure.kind === "refused" || failure.kind === "too_large";
        // This program ends, and that says nothing about the item.
        const isCutOff = failure.kind === "cancelled";
        const lost = isFinal || (!isCutOff && ended - found.since >= lasts);
        return { ...begun, at, failure, lost };
      },
    );
    // Nobody else has it, unless this took longer than it may.
    const isOurs = await place.change(id, tries, next);
    if (isOurs && next?.lost && next.failure) recordLoss(id, tries, next.failure);
  }
  return 0;
}

function recordLoss(id: string, tries: number, failure: Failure): void {
  log.error("delivery", "it was never delivered", { with: { tries }, private: { item: id }, failure });
}

function pauseAfter(tries: number): number {
  return backoff(tries, LONGEST_WAIT, FIRST_WAIT);
}

export interface OutboxOptions<T> extends Pick<Format<T>, "version" | "parse" | "steps"> {
  /** How many items fit, with those that are lost. */
  room: number;
}

interface Items<T> {
  items: readonly Item<T>[];
}

/**
 * Opens a stored list of what has to arrive, for one program. Its version, `parse`, and `steps` are those of one value.
 *
 * ```ts
 * const outbox = await openOutbox(fileSlot("outbox.json"), { version: 1, parse, room: 1000 });
 * await outbox.add({ to: "a", text: "hello" });
 * ```
 */
export async function openOutbox<T>(slot: Slot, options: OutboxOptions<T>): Promise<Outbox<T>> {
  const { room, version, parse, steps = {} } = options;
  checkCount("room", room);
  const store = await openStore<Items<T>>(slot, {
    version,
    initial: { items: [] },
    parse: (data) => ({ items: itemsOf(data).map((one) => readItem(one, parse)) }),
    steps: Object.fromEntries(
      Object.entries(steps).map(([from, step]) => [
        from,
        (data) => ({ items: itemsOf(data).map((one) => Object.assign(one, { value: step(one.value) })) }),
      ]),
    ),
  });
  return new Outbox(slot.name, room, store);
}

function itemsOf(data: unknown): Record<string, unknown>[] {
  if (!isPlain(data) || !("items" in data) || !Array.isArray(data.items) || !data.items.every(isPlain)) {
    throw new TypeError("it is not a list of items");
  }
  return data.items.map((one: object) => ({ ...one }));
}

function readItem<T>(data: Record<string, unknown>, parse: (data: unknown) => T): Item<T> {
  const { id, value, since, at, tries, failure, lost } = data;
  const read = failure === null ? null : parseFailure(failure);
  const isWhole =
    typeof id === "string" &&
    typeof since === "number" &&
    typeof at === "number" &&
    typeof tries === "number" &&
    typeof lost === "boolean";
  if (!isWhole || read === undefined) throw new TypeError("it is not an item");
  return { id, value: parse(value), since, at, tries, failure: read, lost };
}

/** What has to arrive, in a stored value. Use {@link openOutbox}, and {@link deliver} to send it. */
export class Outbox<T> implements Outgoing<T> {
  readonly #name: string;
  readonly #room: number;
  readonly #store: Store<Items<T>>;

  constructor(name: string, room: number, store: Store<Items<T>>) {
    this.#name = name;
    this.#room = room;
    this.#store = store;
  }

  /** Where the old text is, when it could not be read. */
  get setAside(): string | undefined {
    return this.#store.setAside;
  }

  /** Everything that waits, and everything that was lost. Show the lost ones to somebody. */
  get items(): readonly Item<T>[] {
    return this.#store.value.items;
  }

  /** Saves something that has to arrive, and answers its id. One with the id of an item that is there already is the same item. Fails when there is no room. */
  async add(value: T, id?: string): Promise<string> {
    const added = item(value, id);
    await this.#store.update(({ items }) => {
      const same = items.find((one) => one.id === added.id);
      if (same?.lost) {
        const reason = `the item ${added.id} was given up. Try it again, or remove it`;
        throw new Failure("refused", reason, { peer: this.#name, attempts: 1 });
      }
      if (same) return { items };
      if (items.length >= this.#room) {
        const reason = `it has room for ${this.#room} items, and all of it is taken`;
        throw new Failure("unavailable", reason, { peer: this.#name, attempts: 1 });
      }
      return { items: [...items, added] };
    });
    return added.id;
  }

  /** Lets an item be tried again from the start. */
  async again(id: string): Promise<void> {
    await this.#replace(id, ({ value }) => item(value, id));
  }

  async remove(id: string): Promise<void> {
    await this.#replace(id, () => null);
  }

  async first(): Promise<Item<T> | undefined> {
    const waiting = this.items.filter((one) => !one.lost);
    return waiting.reduce<Item<T> | undefined>(
      (first, one) => (first && first.at <= one.at ? first : one),
      undefined,
    );
  }

  async change(id: string, tries: number, next: Item<T> | null): Promise<boolean> {
    let isMine = false;
    await this.#replace(id, (one) => {
      isMine = one.tries === tries && !one.lost;
      return isMine ? next : one;
    });
    return isMine;
  }

  #replace(id: string, change: (one: Item<T>) => Item<T> | null): Promise<void> {
    return this.#store.update(({ items }) => ({
      items: items.flatMap((one) => (one.id === id ? (change(one) ?? []) : one)),
    }));
  }
}

export interface PeriodOptions {
  /** How long a period is, in milliseconds. */
  every: number;
  /** When one of them starts, in milliseconds since 1970, such as an hour for days that begin at one in the morning. */
  offset: number;
  /** How many of those that were missed are still worth doing. */
  most: number;
}

/**
 * The starts of the periods that have ended since the one that was `done` last, the oldest first. Do each of them, and write its start down before the next one.
 *
 * ```ts
 * for (const day of periods(state.value.lastReport, Date.now(), { every: 86_400_000, offset: 0, most: 7 })) {
 *   await report(day);
 *   await state.set({ lastReport: day });
 * }
 * ```
 */
export function periods(done: number | null, now: number, { every, offset, most }: PeriodOptions): number[] {
  checkCount("every", every);
  checkCount("most", most);
  const numberOf = (time: number) => Math.floor((time - offset) / every);
  const last = numberOf(now) - 1;
  // One in the future came from a clock that was wrong.
  const next = done === null || done > now ? last : numberOf(done) + 1;
  const first = Math.max(next, last - most + 1, 0);
  return Array.from(
    { length: Math.max(0, last - first + 1) },
    (_, index) => offset + (first + index) * every,
  );
}
