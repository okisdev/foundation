import { call } from "./call.ts";
import { Failure, wordsOf } from "./failure.ts";
import { log } from "./log.ts";
import { equal, freeze, isPlain } from "./plain.ts";

/** A place that holds one text and replaces it completely or not at all. */
export interface Slot {
  /** Names the place in failures, such as a path. */
  readonly name: string;
  /** The text, or nothing when there is none. Throws a `broken` failure when what is there is not text. */
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** Moves the text to another name and returns that name. */
  setAside(): Promise<string>;
  /** Runs a step while nobody else who asks the same way changes the text, for a place that several share, such as the tabs of a browser. */
  alone?<R>(step: () => Promise<R>): Promise<R>;
}

const alone = <R>(slot: Slot, step: () => Promise<R>): Promise<R> => (slot.alone ? slot.alone(step) : step());

/** How a value is stored. */
export interface Format<T> {
  /** Goes up by one whenever older data no longer reads as this type, or means something else. */
  version: number;
  /** The value before anything is stored. */
  initial: T;
  /** Checks that data has the shape of this version, and throws when it has not. The `parse` of a schema library fits. */
  parse(data: unknown): T;
  /** `steps[1]` turns data of version 1 into data of version 2. JSON without a version, as an app stored it before it used this, is version 0. */
  steps?: Readonly<Record<number, (data: unknown) => unknown>>;
}

/**
 * Reads the value. Without one the store holds the initial value, and nothing is written yet.
 *
 * Data of a newer version is refused. Text that cannot be read as data is moved aside, see {@link Store.setAside}.
 *
 * ```ts
 * const settings = await openStore(fileSlot("settings.json"), { version: 1, initial: { theme: "light" }, parse });
 * await settings.set({ theme: "dark" });
 * ```
 */
export async function openStore<T>(slot: Slot, format: Format<T>): Promise<Store<T>> {
  try {
    const found = await alone(slot, () => find(slot, format));
    return new Store(slot, format, found);
  } catch (error) {
    throw Failure.from(error).by(slot.name, 1);
  }
}

async function find<T>(slot: Slot, format: Format<T>): Promise<Found<T>> {
  const seen = await slot.read().catch((error: unknown) => {
    if (error instanceof Failure && error.kind === "broken") return undefined;
    throw error;
  });
  // A copy, because the store makes its value unchangeable.
  const initial = () => readBack(encode(format, format.initial), format);
  if (seen === null) return { value: initial() };
  const found = seen === undefined ? undefined : decode(seen, format);
  if (found && seen !== undefined) return { ...found, seen };
  const setAside = await slot.setAside();
  const failure = new Failure("broken", "it cannot be read", { peer: slot.name, attempts: 1 });
  log.error("state", "what was stored cannot be read and was set aside", {
    private: { aside: setAside },
    failure,
  });
  return { value: initial(), setAside };
}

interface Found<T> {
  value: T;
  /** Whether it was stored in this version. */
  current?: boolean;
  /** The text it came from. */
  seen?: string;
  setAside?: string;
}

/** One value in one place. It exists only once the place has been read, so nothing can overwrite data it never saw. */
export class Store<T> {
  /** Where the old text is, when it could not be read. Tell the person, because it may be the only copy. */
  readonly setAside: string | undefined;
  readonly #slot: Slot;
  readonly #format: Format<T>;
  #value: T;
  /** What the place held when it was last read or written. */
  #seen: string | undefined;
  /** The value as this version stores it, once it is stored like that. */
  #stored: string | undefined;
  #saving: Promise<void> = Promise.resolve();

  /** Use {@link openStore}. */
  constructor(slot: Slot, format: Format<T>, found: Found<T>) {
    this.#slot = slot;
    this.#format = format;
    this.#value = freeze(found.value);
    this.#seen = found.seen;
    if (found.current) {
      try {
        this.#stored = encode(format, found.value);
      } catch {
        // `parse` can make something of it that could not be saved like this.
        this.#stored = found.seen;
      }
    }
    this.setAside = found.setAside;
  }

  /** The value. It cannot be changed in place, because such a change would never be saved. */
  get value(): T {
    return this.#value;
  }

  /**
   * Saves a new value, after every save that began before it. When that fails, the old one stays, in the place and here.
   *
   * It is refused when another program, or another tab, stored something in the meantime. Open the place again to see what.
   */
  async set(value: T): Promise<void> {
    // Now, because the caller may go on changing its object.
    const text = this.#encoded(value);
    await this.#next(() => text);
  }

  /** Saves what `change` makes of the value that the save before it left, so that of two changes at once none is lost. */
  async update(change: (value: T) => T): Promise<void> {
    await this.#next(() => this.#encoded(change(this.#value)));
  }

  #encoded(value: T): string {
    try {
      return encode(this.#format, value);
    } catch (error) {
      throw Failure.from(error).by(this.#slot.name, 1);
    }
  }

  async #next(text: () => string): Promise<void> {
    const save = this.#saving.then(() => alone(this.#slot, () => this.#save(text())));
    this.#saving = save.catch(() => {});
    try {
      await save;
    } catch (error) {
      throw Failure.from(error).by(this.#slot.name, 1);
    }
  }

  async #save(text: string): Promise<void> {
    const now = await this.#slot.read();
    if (now !== null && now !== this.#seen) {
      throw new Failure("refused", "another program stored something else");
    }
    if (now !== null && text === this.#stored) return;
    // What is kept here is what a restart would find, not the object of the caller.
    const again = freeze(readBack(text, this.#format));
    await this.#slot.write(text);
    this.#seen = text;
    this.#stored = text;
    this.#value = again;
  }

  /**
   * Makes one pass over the world and does what is missing, removals first. `wanted` picks the items out of the stored value.
   *
   * Returns what is still pending and why. Run it at the start of the program, after each change, and again while anything is pending. It is refused until a value was saved, because an empty wish would remove everything.
   */
  async reconcile<I>(
    wanted: (value: T) => ReadonlyMap<string, I>,
    world: World<I>,
  ): Promise<Map<string, Failure>> {
    if (this.#seen === undefined) {
      const reason = "nothing was saved here, so nobody knows what is wanted";
      throw new Failure("refused", reason, { peer: this.#slot.name, attempts: 1 });
    }
    return reconcile(wanted(this.#value), world);
  }
}

function encode<T>(format: Format<T>, data: T): string {
  return JSON.stringify({ version: format.version, data }, refuseLoss, 2);
}

/** What a value is, without anything of what is in it, because a reason ends up in a log. */
function kindOf(value: unknown): string {
  if (typeof value === "number") return String(value);
  if (typeof value !== "object" || value === null) return typeof value;
  const tag = Object.prototype.toString.call(value).slice(8, -1);
  return tag === "Object" ? value.constructor.name : tag;
}

/** A Map, bytes, a Blob, a class with private fields: JSON sees only the open fields of an object, and these keep their content elsewhere. */
function hidesContent(value: unknown): boolean {
  if (isPlain(value) || typeof value !== "object" || value === null) return false;
  const isBuiltIn = Object.prototype.toString.call(value) !== "[object Object]";
  // The Blob of React Native looks like any other object.
  return (
    isBuiltIn || Object.keys(value).length === 0 || (typeof Blob === "function" && value instanceof Blob)
  );
}

/** JSON turns these into something else without a word. A field that is `undefined` it only leaves out. */
function refuseLoss(this: Record<string, unknown>, key: string, value: unknown): unknown {
  // Before its `toJSON` took part.
  const own = this[key];
  const lost =
    (typeof value === "number" && !Number.isFinite(value)) ||
    (value === null && own instanceof Date) ||
    (Array.isArray(this) && ["undefined", "function", "symbol"].includes(typeof value)) ||
    hidesContent(value);
  if (lost) throw new Failure("refused", `a value of the kind ${kindOf(own)} cannot be stored`);
  return value;
}

function readBack<T>(text: string, format: Format<T>): T {
  try {
    const found = decode(text, format);
    if (found?.current) return found.value;
  } catch {
    // Falls through to the same refusal.
  }
  throw new Failure("refused", "the value could not be read back");
}

/** The value and whether it was stored in this version, or nothing when the text is not data at all. */
function decode<T>(text: string, format: Format<T>): { value: T; current: boolean } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const { version, data: stored } = unwrap(json, format.version);
  if (version > format.version) {
    const reads = `this program reads up to version ${format.version}`;
    throw new Failure("refused", `it was stored as version ${version}, and ${reads}`);
  }
  if (version === format.version) {
    try {
      return { value: format.parse(stored), current: true };
    } catch {
      return undefined;
    }
  }
  let data = stored;
  for (let from = version; from < format.version; from++) {
    const step = format.steps?.[from];
    if (!step) throw new Failure("refused", `there is no step forward from version ${from}`);
    data = step(data);
  }
  return { value: format.parse(data), current: false };
}

/** Takes the data out of its envelope. Anything that is not exactly one is data from before there were versions. */
function unwrap(json: unknown, newest: number): { version: number; data: unknown } {
  const before = { version: 0, data: json };
  if (typeof json !== "object" || json === null || !("version" in json)) return before;
  const version = Number.isInteger(json.version) ? Number(json.version) : -1;
  // What a newer version stores beside the data is unknown here, so its number is enough.
  if (version > newest) return { version, data: undefined };
  const exact = version >= 0 && "data" in json && Object.keys(json).length === 2;
  return exact ? { version, data: json.data } : before;
}

/** What keeps texts under a name: `localStorage` in a browser, `expo-sqlite/kv-store` or `AsyncStorage` on a phone. */
export interface Texts {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, text: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

/** How long another tab may take to save. */
const TURN = 5000;

/** A place among the texts of a platform, which replaces each one at once. The tabs of a browser take turns. */
export function textSlot(texts: Texts, key: string): Slot {
  const write = async (name: string, text: string) => {
    try {
      await texts.setItem(name, text);
    } catch (error) {
      throw new Failure("unavailable", wordsOf(error), { cause: error });
    }
  };
  return {
    name: key,
    read: async () => texts.getItem(key),
    write: (text) => write(key, text),
    setAside: async () => {
      let number = 1;
      while ((await texts.getItem(`${key}.unreadable-${number}`)) !== null) number++;
      const aside = `${key}.unreadable-${number}`;
      await write(aside, (await texts.getItem(key)) ?? "");
      await texts.removeItem(key);
      return aside;
    },
    alone: (step) => {
      // A phone app has no tabs, and no locks either.
      const { navigator } = globalThis as { navigator?: { locks?: LockManager } };
      const locks = navigator?.locks;
      if (!locks) return step();
      return call(key, { within: TURN }, ({ signal }) =>
        locks.request(`foundation:${key}`, { signal }, step),
      );
    },
  };
}

/** The part of the world a program is responsible for: what is there, and how to change it. {@link Store.reconcile} makes it what is wanted. */
export interface World<T> {
  /** Reads what is there. Ask the world itself, never a memory of earlier passes. */
  list(): Promise<ReadonlyMap<string, T>>;
  /** Adds an item, or changes it to what is wanted. */
  apply(key: string, item: T): Promise<void>;
  /** Removes an item nobody wants. */
  remove(key: string): Promise<void>;
}

async function reconcile<T>(wanted: ReadonlyMap<string, T>, world: World<T>): Promise<Map<string, Failure>> {
  const actual = await world.list().catch((error: unknown) => {
    throw Failure.from(error);
  });
  const pending = new Map<string, Failure>();
  const step = async (key: string, change: () => Promise<void>) => {
    try {
      await change();
    } catch (error) {
      pending.set(key, Failure.from(error));
    }
  };
  for (const key of actual.keys()) {
    if (!wanted.has(key)) await step(key, () => world.remove(key));
  }
  for (const [key, item] of wanted) {
    if (!actual.has(key) || !equal(actual.get(key), item)) await step(key, () => world.apply(key, item));
  }
  return pending;
}

/** A database that keeps its version inside. */
export interface Versions {
  /** The version it has now, 0 for a new one. */
  version(): Promise<number>;
  /** Brings it to the version after the one it has, and saves that number in the same transaction. */
  step(to: number): Promise<void>;
}

/**
 * Brings a database forward to the `newest` version, one step at a time. One of a newer version is refused and left alone.
 *
 * Another process may do the same at the same time. Its steps count, and a step that fails because of them is no failure.
 */
export async function bringForward(peer: string, newest: number, database: Versions): Promise<void> {
  try {
    let version = await database.version();
    while (version < newest) {
      const to = version + 1;
      const failure = await database.step(to).then(
        () => undefined,
        (error: unknown) => Failure.from(error),
      );
      version = await database.version();
      if (version < to) {
        throw failure ?? new Failure("broken", `the step to version ${to} did not save its number`);
      }
    }
    if (version > newest) {
      const reads = `this program reads up to version ${newest}`;
      throw new Failure("refused", `it has version ${version}, and ${reads}`);
    }
  } catch (error) {
    throw Failure.from(error).by(peer, 1);
  }
}
