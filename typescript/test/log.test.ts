import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
  deliver,
  Failure,
  type Level,
  log,
  type LogRecord,
  openOutbox,
  openStore,
  type RecordDetails,
  shared,
  type Slot,
  work,
} from "../src/index.ts";
import { fileLog } from "../src/node/index.ts";
import { told } from "../src/service/index.ts";
import { FORMAT } from "./name.ts";
import { cases, type ExpectedFailure, expectData, onVirtualClock, only } from "./standard.ts";

let folder: string;
let records: LogRecord[];
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "foundation-"));
  records = [];
  log.to({ write: (given) => void records.push(...given) });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(folder, { recursive: true });
});

/** The words of the cases do not stand in the code. */
const say = (level: Level, from: string, says: string, details?: RecordDetails) =>
  log[level](from, says as never, details);

interface WrittenCase {
  record: { level: Level; from: string; says: string } & RecordDetails;
  expect: { whole: unknown; shared: unknown };
}

cases<WrittenCase>(
  "log",
  "written",
  { case: ["record"], expect: ["whole", "shared"] },
  async ({ record, expect: expected }) => {
    vi.useFakeTimers({ now: 0 });
    const { level, from, says, ...details } = record;
    only(details, ["with", "private", "failure"]);
    const kept = fileLog(join(folder, "app.log"), { size: 10_000 });
    log.to(kept);
    say(level, from, says, details);
    await log.flush(1000);
    expect(await kept.records()).toEqual([expected.whole]);
    expect(
      (await kept.shared())
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([expected.shared]);
  },
);

interface EndsCase {
  work?: { restarts: number; failure: ExpectedFailure };
  delivery?: { lasts: number; failure: ExpectedFailure };
  told?: ExpectedFailure & { id?: string };
  aside?: string;
  expect: {
    level: Level;
    from: string;
    says: string;
    with?: object;
    failure: ExpectedFailure & { id?: string };
    named?: boolean;
  }[];
}

function failureOf({ kind, reason = "", ...details }: ExpectedFailure & { id?: string }): Failure {
  only(details, ["peer", "about", "code", "with", "id"]);
  return new Failure(kind, reason, details);
}

function memory(text: string | null): Slot {
  return {
    name: "memory",
    read: async () => text,
    write: async (next) => void (text = next),
    setAside: async () => "aside",
  };
}

cases<EndsCase>(
  "log",
  "ends",
  { case: ["work", "delivery", "told", "aside"] },
  async ({ work: works, delivery, told: tells, aside, expect: expected }) => {
    vi.useFakeTimers();
    let heard: { id?: string | undefined } = {};
    if (works) {
      only(works, ["restarts", "failure"]);
      const { restarts, failure } = works;
      const worker = work("sync", { quiet: 1000, restarts }, () => Promise.reject(failureOf(failure)));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(worker.status.state).toBe("failed");
    }
    if (delivery) {
      only(delivery, ["lasts", "failure"]);
      const { lasts, failure } = delivery;
      const outbox = await openOutbox(memory(null), { version: 1, parse: String, room: 1 });
      await outbox.add("hello");
      const pass = () =>
        deliver(outbox, { peer: "mail", within: 1000, lasts }, () => Promise.reject(failureOf(failure)));
      while (await onVirtualClock(pass())) await vi.advanceTimersByTimeAsync(10_000);
    }
    if (tells) {
      const failure = failureOf(tells);
      heard = told(failure);
      expect(told(failure)).toEqual(heard);
    }
    if (aside !== undefined) await openStore(memory(aside), FORMAT);
    await log.flush(1000);
    expect(records.map(({ level, from, says }) => ({ level, from, says }))).toEqual(
      expected.map(({ level, from, says }) => ({ level, from, says })),
    );
    for (const [index, one] of expected.entries()) {
      only(one, ["level", "from", "says", "with", "failure", "named"]);
      const record = records[index]!;
      const { id, ...failure } = one.failure;
      expect(record.with).toEqual(one.with);
      expectData(record.failure!, failure);
      if (id !== undefined) expect(record.failure!.id).toBe(id);
      if (!one.named) continue;
      expect(record.failure!.id).toMatch(/^[0-9a-hjkmnp-tv-z]{8}$/);
      expect(heard.id).toBe(record.failure!.id);
    }
  },
);

interface FileCase {
  size: number;
  before?: string;
  records: number;
  expect: { last: number; least: number };
}

cases<FileCase>(
  "log",
  "file",
  { case: ["size", "before", "records"], expect: ["last", "least"] },
  async ({ size, before, records: count, expect: expected }) => {
    const path = join(folder, "app.log");
    if (before !== undefined) writeFileSync(path, before);
    const kept = fileLog(path, { size });
    log.to(kept);
    for (let n = 1; n <= count; n++) {
      log.info("test", "numbered", { with: { n } });
      if (n % 500 === 0) await log.flush(10_000);
    }
    expect(await log.flush(10_000)).toBe(true);
    const numbers = (await fileLog(path, { size }).records()).map((record) => record.with!["n"]);
    expect(numbers.at(-1)).toBe(expected.last);
    expect(numbers.length).toBeGreaterThanOrEqual(expected.least);
    expect(numbers).toEqual(numbers.map((_, index) => expected.last - numbers.length + 1 + index));
    const files = readdirSync(folder).map((name) => statSync(join(folder, name)));
    expect(files.reduce((sum, file) => sum + file.size, 0)).toBeLessThanOrEqual(size);
  },
);

interface FullCase {
  records: number;
  expect: { written: number; lost: number };
}

cases<FullCase>(
  "log",
  "full",
  { case: ["records"], expect: ["written", "lost"] },
  async ({ records: count, expect: expected }) => {
    let goOn = () => {};
    const hangs = new Promise<void>((resolve) => (goOn = resolve));
    log.to({
      write: async (given) => {
        await hangs;
        records.push(...given);
      },
    });
    for (let n = 1; n <= count; n++) log.info("test", "numbered", { with: { n } });
    expect(await log.flush(10)).toBe(false);
    goOn();
    expect(await log.flush(10_000)).toBe(true);
    expect(records.filter(({ from }) => from === "test")).toHaveLength(expected.written);
    const lost = records.filter(({ from }) => from === "log");
    expect(lost).toHaveLength(expected.lost > 0 ? 1 : 0);
    for (const one of lost) {
      expect(one).toMatchObject({
        level: "warning",
        says: "records were lost",
        with: { count: expected.lost },
      });
    }
  },
);

test("a place that fails harms nobody, and what it lost is counted", async () => {
  let isBroken = true;
  log.to({
    write: (given) => {
      if (isBroken) throw new Error("no space left");
      records.push(...given);
    },
  });
  log.info("test", "numbered");
  log.info("test", "numbered");
  expect(await log.flush(1000)).toBe(true);
  isBroken = false;
  log.info("test", "numbered");
  await log.flush(1000);
  expect(records.map(({ from, with: values }) => [from, values])).toEqual([
    ["log", { count: 2 }],
    ["test", undefined],
  ]);
});

test("only its owner can read the file, and a folder that is missing is made", async () => {
  for (const name of ["app.log", "app.log.old"]) writeFileSync(join(folder, name), "", { mode: 0o644 });
  log.to(fileLog(join(folder, "app.log"), { size: 1000 }));
  log.info("test", "numbered");
  await log.flush(1000);
  for (const name of ["app.log", "app.log.old"]) {
    expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600);
  }
  const path = join(folder, "a/b/app.log");
  log.to(fileLog(path, { size: 1000 }));
  log.info("test", "numbered");
  await log.flush(1000);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(folder, "a/b")).mode & 0o777).toBe(0o700);
});

test("a file that cannot be written for a while goes on afterwards", async () => {
  const path = join(folder, "app.log");
  mkdirSync(path);
  const kept = fileLog(path, { size: 1000 });
  log.to(kept);
  log.info("test", "numbered", { with: { n: 1 } });
  await log.flush(1000);
  rmdirSync(path);
  log.info("test", "numbered", { with: { n: 2 } });
  await log.flush(1000);
  expect((await kept.records()).map((record) => record.with)).toEqual([{ count: 1 }, { n: 2 }]);
});

test("what happened is said in words that stand in the code", () => {
  const name: string = folder;
  // @ts-expect-error a name is a value
  log.info("test", `it added ${name}`);
  // @ts-expect-error so is every text that nobody knows yet
  log.info("test", name);
  expect(shared({ at: 0, level: "info", from: "test", says: "a", private: { name } })).toEqual({
    at: 0,
    level: "info",
    from: "test",
    says: "a",
  });
});

test("a record that is too long is lost alone", async () => {
  const kept = fileLog(join(folder, "app.log"), { size: 1000 });
  log.to(kept);
  for (const text of ["a", "x".repeat(1000), "b"]) log.info("test", "numbered", { private: { text } });
  await log.flush(1000);
  expect((await kept.records()).map((record) => record.private ?? record.with)).toEqual([
    { text: "a" },
    { text: "b" },
    { count: 1 },
  ]);
});

test("a log that had a larger size before keeps its newest lines", async () => {
  const path = join(folder, "app.log");
  log.to(fileLog(path, { size: 100_000 }));
  for (let n = 1; n <= 500; n++) log.info("test", "numbered", { with: { n } });
  await log.flush(1000);
  // What a crash cut off takes no room.
  appendFileSync(path, "x".repeat(1000));
  const kept = fileLog(path, { size: 4000 });
  log.to(kept);
  log.info("test", "numbered", { with: { n: 501 } });
  await log.flush(1000);
  expect((await kept.records()).at(-1)!.with).toEqual({ n: 501 });
  expect((await kept.records()).at(-2)!.with).toEqual({ n: 500 });
  const sizes = readdirSync(folder).map((name) => statSync(join(folder, name)).size);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(2000);
});

test("a log that is too small for anything does not try forever", async () => {
  log.to(fileLog(join(folder, "app.log"), { size: 100 }));
  log.info("test", "numbered");
  log.info("test", "numbered");
  expect(await log.flush(1000)).toBe(true);
  log.to({ write: (given) => void records.push(...given) });
  log.info("test", "numbered");
  await log.flush(1000);
  expect(records.map((record) => record.with)).toEqual([{ count: 2 }, undefined]);
});

test("what was written before the file could not be turned counts as written", async () => {
  const path = join(folder, "app.log");
  const kept = fileLog(path, { size: 1000 });
  log.to(kept);
  log.info("test", "numbered", { with: { n: 1 } });
  await log.flush(1000);
  mkdirSync(`${path}.old`);
  for (let n = 2; n <= 20; n++) log.info("test", "numbered", { with: { n } });
  await log.flush(1000);
  rmdirSync(`${path}.old`);
  log.info("test", "numbered", { with: { n: 21 } });
  await log.flush(1000);
  const numbers = (await kept.records()).map((record) => record.with);
  const written = numbers.length - 2;
  expect(written).toBeGreaterThan(1);
  expect(numbers.at(-2)).toEqual({ count: 20 - written });
  expect(numbers.at(-1)).toEqual({ n: 21 });
});

test("an error whose stack fails is recorded all the same", async () => {
  const error = Object.defineProperty(new Error("odd"), "stack", {
    get: () => {
      throw new Error("no stack");
    },
  });
  const { id } = told(error);
  await log.flush(1000);
  expect(records.map(({ failure }) => failure!.id)).toEqual([id]);
});

test("nothing happens at the moment of recording", () => {
  log.info("test", "numbered");
  expect(records).toEqual([]);
});

test("an item is given up once, however many try", async () => {
  const items = [{ id: "a", value: "a", since: 0, at: 0, tries: 2, failure: null, lost: false }];
  const slot = memory(JSON.stringify({ version: 1, data: { items } }));
  const outbox = await openOutbox(slot, { version: 1, parse: String, room: 1 });
  const pass = () => deliver(outbox, { peer: "ada@example.com", within: 1000, lasts: 1000 }, async () => {});
  await Promise.all([pass(), pass()]);
  await log.flush(1000);
  expect(records.map(({ from, says }) => [from, says])).toEqual([["delivery", "it was never delivered"]]);
  expect(JSON.stringify(records.map(shared))).not.toContain("ada");
});
