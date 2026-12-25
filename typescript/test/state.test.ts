import { fork } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  bringForward,
  Failure,
  openStore,
  type Slot,
  type Texts,
  textSlot,
  type World,
} from "../src/index.ts";
import { fileSlot, replace } from "../src/node/index.ts";
import { FORMAT, type Name } from "./name.ts";
import { cases, type ExpectedFailure, expectFailure, outcome } from "./standard.ts";

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), "foundation-"))));
afterEach(() => rmSync(folder, { recursive: true }));

/** Changes whenever the file is replaced. */
const inode = (path: string) => (existsSync(path) ? statSync(path).ino : undefined);

interface FileCase {
  stored: string | null;
  set?: Name;
  meanwhile?: string | null;
  linked?: boolean;
  blocked?: boolean;
  expect: {
    value?: Name;
    failure?: ExpectedFailure;
    after?: unknown;
    written?: boolean;
    setAside?: boolean;
    saveFails?: boolean;
    private?: boolean;
    linked?: boolean;
  };
}

cases<FileCase>(
  "state",
  "file",
  {
    case: ["stored", "set", "meanwhile", "linked", "blocked"],
    expect: ["value", "failure", "after", "written", "setAside", "saveFails", "private", "linked"],
  },
  async ({ stored, set, meanwhile, linked, blocked, expect: expected }) => {
    const real = join(folder, "state.json");
    if (stored !== null) writeFileSync(real, stored);
    const path = linked ? join(folder, "link.json") : real;
    if (linked) symlinkSync(real, path);
    const before = inode(real);
    const { value: store, error } = await outcome(openStore(fileSlot(path), FORMAT));
    expectFailure(error, expected.failure);
    if (store && set) {
      if (meanwhile === null) rmSync(real);
      else if (meanwhile !== undefined) await replace(real, meanwhile);
      if (blocked) chmodSync(folder, 0o500);
      const saved = await outcome(store.set(set));
      chmodSync(folder, 0o700);
      if (expected.saveFails) expect(saved.error).toBeInstanceOf(Failure);
      else expect(saved.error).toBeUndefined();
    }
    expect(store?.value).toEqual(expected.value);
    expect(store?.setAside && readFileSync(store.setAside, "utf8")).toBe(
      expected.setAside ? stored : undefined,
    );
    if (expected.after !== undefined) {
      expect(existsSync(real) ? JSON.parse(readFileSync(real, "utf8")) : null).toEqual(expected.after);
    }
    if (expected.written !== undefined) expect(inode(real) !== before).toBe(expected.written);
    if (expected.written === false) expect(readFileSync(real, "utf8")).toBe(stored);
    if (expected.private) expect(statSync(real).mode & 0o077).toBe(0);
    if (expected.linked) expect(lstatSync(path).isSymbolicLink()).toBe(true);
    expect(readdirSync(folder).filter((name) => name.endsWith(".new"))).toEqual([]);
  },
);

interface ReplaceCase {
  mode: string | null;
  expect: { mode: string };
}

cases<ReplaceCase>("state", "replace", { case: ["mode"], expect: ["mode"] }, async (given) => {
  const path = join(folder, "own.txt");
  if (given.mode !== null) {
    writeFileSync(path, "old");
    chmodSync(path, Number.parseInt(given.mode, 8));
  }
  await replace(path, "new");
  expect(readFileSync(path, "utf8")).toBe("new");
  expect((statSync(path).mode & 0o777).toString(8)).toBe(given.expect.mode);
});

interface VersionsCase {
  found: number;
  newest: number;
  fails?: number;
  forgets?: number;
  elsewhere?: number;
  expect: { version: number; steps: number[]; failure?: ExpectedFailure };
}

cases<VersionsCase>(
  "state",
  "versions",
  { case: ["found", "newest", "fails", "forgets", "elsewhere"], expect: ["version", "steps", "failure"] },
  async ({ found, newest, fails, forgets, elsewhere, expect: expected }) => {
    let version = found;
    const steps: number[] = [];
    const running = bringForward("database", newest, {
      version: async () => version,
      step: async (to) => {
        if (elsewhere !== undefined && version < elsewhere) {
          version = elsewhere;
          throw new Failure("refused", "table exists");
        }
        if (to === fails) throw new Failure("refused", "no such table");
        if (to === forgets) return;
        version = to;
        steps.push(to);
      },
    });
    expectFailure((await outcome(running)).error, expected.failure);
    expect([version, steps]).toEqual([expected.version, expected.steps]);
  },
);

/** A place in memory. Every write takes less time than the one before it. */
function slow(text: string | null = null): Slot & { text: string | null } {
  let time = 50;
  return {
    name: "slow",
    text,
    async read() {
      return this.text;
    },
    async write(next) {
      await delay((time -= 20));
      this.text = next;
    },
    async setAside() {
      return "aside";
    },
  };
}

test("saves happen in the order they were asked for", async () => {
  const slot = slow();
  const store = await openStore(slot, FORMAT);
  await Promise.all(["a", "b"].map((name) => store.set({ name })));
  expect(store.value).toEqual({ name: "b" });
  expect(JSON.parse(slot.text!).data).toEqual({ name: "b" });
});

describe("what JSON would turn into something else", () => {
  const open = async () => {
    const slot = slow();
    const store = await openStore<unknown>(slot, { version: 1, initial: null, parse: (data) => data });
    return { slot, store };
  };
  class Hidden {
    #secret = "secret";
    tell() {
      return this.#secret;
    }
  }
  class Point {
    x = 1;
  }

  test.each<[string, unknown]>([
    ["NaN", Number.NaN],
    ["-Infinity", { deep: [-Infinity] }],
    ["undefined", [undefined]],
    ["Date", { at: new Date(Number.NaN) }],
    ["Map", Object.assign(new Map([["a", 1]]), { version: 1 })],
    ["Set", { list: new Set([1]) }],
    ["Uint8Array", new Uint8Array(2)],
    ["ArrayBuffer", new ArrayBuffer(2)],
    ["Blob", Object.assign(new Blob(["a"]), { preview: "a" })],
    ["URLSearchParams", new URLSearchParams({ password: "secret" })],
    ["Hidden", { draft: new Hidden() }],
  ])("%s is refused by its name, without its content", async (name, value) => {
    const { slot, store } = await open();
    const { error } = await outcome(store.set(value));
    expect(error).toMatchObject({ kind: "refused", reason: `a value of the kind ${name} cannot be stored` });
    expect(slot.text).toBeNull();
  });

  test("the Blob of React Native is refused, which looks like any other object", async () => {
    class NativeBlob {
      static [Symbol.hasInstance] = (value: object) => "blobId" in value;
      blobId = "1";
    }
    vi.stubGlobal("Blob", NativeBlob);
    const { store } = await open();
    await expect(store.set(new NativeBlob())).rejects.toMatchObject({ kind: "refused" });
    vi.unstubAllGlobals();
  });

  test("without a Blob in the world, nothing is one", async () => {
    vi.stubGlobal("Blob", undefined);
    const { store } = await open();
    await store.set(new Point());
    expect(store.value).toEqual({ x: 1 });
    vi.unstubAllGlobals();
  });

  test("what was stored opens again, whatever `parse` makes of it", async () => {
    class Preferences {
      declare theme?: string;
    }
    const parse = (data: unknown) => Object.assign(new Preferences(), data);
    const format = { version: 1, initial: Object.assign(new Preferences(), { theme: "dark" }), parse };
    const { slot } = await open();
    const store = await openStore(slot, format);
    await store.set(Object.assign(new Preferences(), { theme: undefined }));
    const again = await openStore(slot, format);
    expect(again.value).toBeInstanceOf(Preferences);
    const written = vi.spyOn(slot, "write");
    await again.set(Object.assign(new Preferences(), { theme: undefined }));
    expect(written).not.toHaveBeenCalled();
    await again.set(format.initial);
    expect((await openStore(slot, format)).value.theme).toBe("dark");
  });

  test.each<[string, unknown, unknown]>([
    ["an object with fields of a class", new Point(), { x: 1 }],
    ["a date", { at: new Date(0) }, { at: "1970-01-01T00:00:00.000Z" }],
    ["a field that is undefined", { a: undefined, b: null }, { b: null }],
    ["an object without a prototype", Object.assign(Object.create(null), { a: 1 }), { a: 1 }],
    ["an empty object", {}, {}],
    ["data of another window", runInNewContext("({ list: [1, {}] })"), { list: [1, {}] }],
  ])("%s is stored", async (_name, value, stored) => {
    const { store } = await open();
    await store.set(value);
    expect(store.value).toEqual(stored);
  });
});

test("a value that is frozen on the outside is frozen inside too", async () => {
  const parse = (data: unknown) => Object.freeze(data as { list: string[] });
  const store = await openStore(slow(), { version: 1, initial: { list: ["a"] }, parse });
  expect(() => store.value.list.push("b")).toThrow(TypeError);
});

test("a value of another window is frozen too", async () => {
  const parse = () => runInNewContext('({ list: ["a"] })') as { list: string[] };
  const store = await openStore(slow(), { version: 1, initial: parse(), parse });
  expect([Object.isFrozen(store.value), Object.isFrozen(store.value.list)]).toEqual([true, true]);
});

test("the way to a file goes through the folders that the system goes through", async () => {
  mkdirSync(join(folder, "far/near"), { recursive: true });
  symlinkSync(join(folder, "far/near"), join(folder, "short"));
  const path = `${folder}/short/../state.json`;
  await replace(path, "there");
  expect(readFileSync(path, "utf8")).toBe("there");
  expect(existsSync(join(folder, "state.json"))).toBe(false);
  await expect(replace(`${folder}/missing/../state.json`, "lost")).rejects.toThrow("ENOENT");
  await replace(`${folder}/new/folders/state.json`, "new");
  expect(readFileSync(join(folder, "new/folders/state.json"), "utf8")).toBe("new");
  symlinkSync("short/../linked.json", join(folder, "link.json"));
  await replace(join(folder, "link.json"), "there too");
  expect(readFileSync(join(folder, "far/linked.json"), "utf8")).toBe("there too");
});

test("a value cannot be changed behind the back of its store", async () => {
  const parse = (data: unknown) => data as { list: string[] };
  const format = { version: 1, initial: { list: [] as string[] }, parse };
  const store = await openStore(slow(), format);
  expect(() => store.value.list.push("x")).toThrow(TypeError);
  const mine = { list: ["a"] };
  const saving = store.set(mine);
  mine.list.push("b");
  await saving;
  mine.list.push("c");
  expect(store.value).toEqual({ list: ["a"] });
  expect(format.initial).toEqual({ list: [] });
  expect(Object.isFrozen(format.initial)).toBe(false);
});

test("a file that is not text is set aside as it is", async () => {
  const path = join(folder, "state.json");
  const bytes = Buffer.concat([
    Buffer.from('{"version":2,"data":{"name":"'),
    Buffer.from([0xff]),
    Buffer.from('"}}'),
  ]);
  writeFileSync(path, bytes);
  const store = await openStore(fileSlot(path), FORMAT);
  expect(store.value).toEqual({ name: "new" });
  expect(readFileSync(store.setAside!)).toEqual(bytes);
});

test("a link inside a linked folder leads to the same file as for the system", async () => {
  for (const name of ["real/app", "real/shared", "config"])
    mkdirSync(join(folder, name), { recursive: true });
  writeFileSync(join(folder, "real/shared/s.json"), '{"version":2,"data":{"name":"a"}}');
  symlinkSync("../shared/s.json", join(folder, "real/app/s.json"));
  symlinkSync("../real/app", join(folder, "config/app"));
  const path = join(folder, "config/app/s.json");
  await (await openStore(fileSlot(path), FORMAT)).set({ name: "b" });
  expect((await openStore(fileSlot(path), FORMAT)).value).toEqual({ name: "b" });
  expect(existsSync(join(folder, "config/shared"))).toBe(false);
});

interface CrashCase {
  letters: number;
  kills: number;
  expect: undefined;
}

cases<CrashCase>(
  "state",
  "crash",
  { case: ["letters", "kills"] },
  async ({ letters, kills }) => {
    const path = join(folder, "state.json");
    const whole = new Set(["a", "b"].map((letter) => letter.repeat(letters)));
    for (let kill = 0; kill < kills; kill++) {
      const before = inode(path);
      const saver = fork(new URL("saver.ts", import.meta.url), [path, String(letters)]);
      const gone = new Promise((resolve) => void saver.once("exit", resolve));
      try {
        await expect.poll(() => inode(path), { interval: 1, timeout: 10_000 }).not.toBe(before);
        await delay(Math.random() * 40);
        expect([saver.exitCode, saver.signalCode]).toEqual([null, null]);
      } finally {
        saver.kill("SIGKILL");
        await gone;
      }
      const store = await openStore(fileSlot(path), FORMAT);
      expect(store.setAside).toBeUndefined();
      expect(whole.has(store.value.name)).toBe(true);
    }
  },
  30_000,
);

interface ReconcileCase {
  wanted?: Record<string, number>;
  wantedStored?: string | null;
  actual: Record<string, number>;
  fails?: Record<string, number>;
  passes: number;
  expect: { actual: Record<string, number>; pending?: string[]; failure?: ExpectedFailure; steps: string[] };
}

cases<ReconcileCase>(
  "state",
  "reconcile",
  {
    case: ["wanted", "wantedStored", "actual", "fails", "passes"],
    expect: ["actual", "pending", "failure", "steps"],
  },
  async ({ wanted, wantedStored, actual, fails = {}, passes, expect: expected }) => {
    const slot = fileSlot(join(folder, "wanted.json"));
    const format = { version: 1, initial: {}, parse: (data: unknown) => data as Record<string, number> };
    if (wanted) await (await openStore(slot, format)).set(wanted);
    else if (wantedStored) writeFileSync(slot.name, wantedStored);
    const there = new Map(Object.entries(actual));
    const steps: string[] = [];
    const step = (name: string) => {
      if (!fails[name]) return;
      fails[name]--;
      throw new Failure("unavailable", "not now");
    };
    const world: World<number> = {
      list: async () => {
        step("list");
        return new Map(there);
      },
      apply: async (key, item) => {
        steps.push(`apply ${key}`);
        step(`apply ${key}`);
        there.set(key, item);
      },
      remove: async (key) => {
        steps.push(`remove ${key}`);
        step(`remove ${key}`);
        there.delete(key);
      },
    };
    let last: Awaited<ReturnType<typeof outcome<Map<string, Failure>>>> | undefined;
    for (let pass = 0; pass < passes; pass++) {
      const store = await openStore(slot, format);
      last = await outcome(store.reconcile((value) => new Map(Object.entries(value)), world));
    }
    expectFailure(last?.error, expected.failure);
    expect(last?.value && [...last.value.keys()]).toEqual(expected.pending);
    expect(Object.fromEntries(there)).toEqual(expected.actual);
    expect(steps).toEqual(expected.steps);
  },
);

test("items are compared by what they hold, not by the order of their fields", async () => {
  const steps: string[] = [];
  const world: World<unknown> = {
    list: async () => new Map([["a", { x: [1, { y: 2 }], z: null }]]),
    apply: async (key) => void steps.push(key),
    remove: async (key) => void steps.push(key),
  };
  const format = { version: 1, initial: {}, parse: (data: unknown) => data as Record<string, unknown> };
  const store = await openStore(fileSlot(join(folder, "wanted.json")), format);
  const items = (value: Record<string, unknown>) => new Map(Object.entries(value));
  await store.set({ a: { z: null, x: [1, { y: 2 }] } });
  await store.reconcile(items, world);
  expect(steps).toEqual([]);
  await store.set({ a: { z: null, x: [1, { y: 3 }] } });
  await store.reconcile(items, world);
  expect(steps).toEqual(["a"]);
});

test("a value that could not be read back is refused", async () => {
  const path = join(folder, "measured.json");
  const parse = (data: unknown) => {
    if (typeof data !== "number") throw new TypeError("not a number");
    return data;
  };
  const store = await openStore(fileSlot(path), { version: 1, initial: 0, parse });
  await store.set(1.5);
  const { error } = await outcome(store.set(undefined as never));
  expectFailure(error, { kind: "refused", reason: "read back" });
  expect(store.value).toBe(1.5);
  expect((await openStore(fileSlot(path), { version: 1, initial: 0, parse })).value).toBe(1.5);
});

test("links that lead in a circle are a failure", async () => {
  const [one, two] = [join(folder, "one"), join(folder, "two")];
  symlinkSync(two, one);
  symlinkSync(one, two);
  expectFailure((await outcome(replace(one, "new"))).error, { kind: "refused" });
  expect(lstatSync(one).isSymbolicLink()).toBe(true);
});

test("of two changes at the same moment none is lost", async () => {
  const parse = (data: unknown) => data as string[];
  const store = await openStore(slow(), { version: 1, initial: [] as string[], parse });
  const add = (name: string) => store.update((names) => [...names, name]);
  const mistake = outcome(
    store.update(() => {
      throw new TypeError("a mistake");
    }),
  );
  await Promise.all([add("a"), add("b")]);
  expectFailure((await mistake).error, { kind: "broken", reason: "a mistake" });
  expect(store.value).toEqual(["a", "b"]);
});

test("data that is not plain counts as different", async () => {
  const steps: string[] = [];
  const there = new Map<string, unknown>([["a", new Date(1)]]);
  const world: World<unknown> = {
    list: async () => there,
    apply: async (key) => void steps.push(key),
    remove: async () => {},
  };
  const store = await openStore(slow(), { version: 1, initial: 0, parse: Number });
  await store.set(1);
  await store.reconcile(
    () =>
      new Map<string, unknown>([
        ["a", new Date(2)],
        ["b", undefined],
      ]),
    world,
  );
  expect(steps).toEqual(["a", "b"]);
});

let keys = 0;
const now = <T>(value: T) => value;
const later = async <T>(value: T) => value;
const fail = () => {
  throw new DOMException("the quota is exceeded", "QuotaExceededError");
};

describe.each([
  ["a browser", now, () => fail()],
  ["a phone", later, async () => fail()],
])("the storage of %s", (_, answer, refuse) => {
  const storageOf = (items: Map<string, string>): Texts => ({
    getItem: (key) => answer(items.get(key) ?? null),
    setItem: (key, text) => answer(void items.set(key, text)),
    removeItem: (key) => answer(void items.delete(key)),
  });

  test.each([undefined, {}])("it needs no locks where there are no tabs", async (navigator) => {
    vi.stubGlobal("navigator", navigator);
    const store = await openStore(textSlot(storageOf(new Map()), "name"), FORMAT);
    await store.set({ name: "a" });
    expect(store.value).toEqual({ name: "a" });
    vi.unstubAllGlobals();
  });

  test("another tab is not overwritten", async () => {
    const slot = textSlot(storageOf(new Map()), "name");
    const [one, two] = await Promise.all([1, 2].map(() => openStore(slot, FORMAT)));
    await one!.set({ name: "a" });
    expectFailure((await outcome(two!.set({ name: "b" }))).error, { kind: "refused" });
    expect((await openStore(slot, FORMAT)).value).toEqual({ name: "a" });
  });

  test("tabs that save at the same moment do not overwrite each other", async () => {
    const slot = textSlot(storageOf(new Map()), `shared-${++keys}`);
    const [one, two] = await Promise.all([1, 2].map(() => openStore(slot, FORMAT)));
    const saves = await Promise.allSettled([one!.set({ name: "a" }), two!.set({ name: "b" })]);
    expect(saves.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect((await openStore(slot, FORMAT)).value).toEqual({ name: "a" });
  });

  test("what a tab saves while another one looks at torn text is kept", async () => {
    const items = new Map([["name", "not json"]]);
    const storage = storageOf(items);
    const [one, two] = await Promise.all([1, 2].map(() => openStore(textSlot(storage, "name"), FORMAT)));
    expect([one!.setAside, two!.setAside]).toEqual(["name.unreadable-1", undefined]);
    await two!.set({ name: "a" });
    expect((await openStore(textSlot(storage, "name"), FORMAT)).value).toEqual({ name: "a" });
  });

  test("it holds a value and keeps what it cannot read", async () => {
    const items = new Map([
      ["name", "not json"],
      ["name.unreadable-1", "from before"],
    ]);
    const storage = storageOf(items);
    const store = await openStore(textSlot(storage, "name"), FORMAT);
    expect(store.setAside).toBe("name.unreadable-2");
    await store.set({ name: "a" });
    expect(items.get("name.unreadable-1")).toBe("from before");
    expect(items.get("name.unreadable-2")).toBe("not json");
    expect((await openStore(textSlot(storage, "name"), FORMAT)).value).toEqual({ name: "a" });

    storage.setItem = refuse;
    const { error } = await outcome(store.set({ name: "b" }));
    expectFailure(error, { kind: "unavailable", reason: "quota" });
    expect(store.value).toEqual({ name: "a" });
  });
});
