import { checkTime, sleep } from "./call.ts";
import { dataOf, Failure, type FailureData, parseFailure, parseValues, type Values } from "./failure.ts";
import { isPlain } from "./plain.ts";

/** How many records wait to be written, the one that is being written included. */
const MOST = 1000;

/** `info` for what changed, `warning` for what can pass by itself, `error` for what somebody has to repair. */
export type Level = "info" | "warning" | "error";

/** What happened, for someone who was not there. */
export interface LogRecord {
  /** Milliseconds since 1970. */
  readonly at: number;
  readonly level: Level;
  /** The part of the program. */
  readonly from: string;
  readonly says: string;
  /** Values that say nothing about a person. */
  readonly with?: Values | undefined;
  /** Every other value. It stays on the machine. */
  readonly private?: Values | undefined;
  readonly failure?: FailureData | undefined;
}

export type RecordDetails = Pick<LogRecord, "with" | "private" | "failure">;

/** Where records go. A place that throws loses all records it was given, and the log counts them. */
export interface LogPlace {
  /** Writes everything that waits, the oldest first. It is asked again only when it is done. It can return those that it could not take. */
  write(records: readonly LogRecord[]): void | Promise<void | readonly LogRecord[]>;
}

/** Only a text that stands in the code. What differs from one time to the next is a value. */
// oxlint-disable-next-line typescript/no-generated-empty-object-type -- only an object that needs nothing fits a pattern of texts, and none fits a single one
type Constant<S extends string> = Record<never, never> extends Record<S, true> ? never : S;

/** The errors of the platform: those of the program, or the console of a page. */
const platform: LogPlace = {
  write: async (records) => {
    for (const record of records) print(record);
    await drained();
  },
};

function print(record: LogRecord): void {
  // In Node, `console.info` writes to the output, which belongs to the answer of the program.
  // oxlint-disable-next-line no-restricted-properties -- this is the way through
  const say = record.level === "error" ? console.error : console.warn;
  say(JSON.stringify(record));
}

interface Output {
  writableNeedDrain?: boolean;
  once?: (event: "drain" | "close", listener: () => void) => void;
}

/** In Node, the console keeps in memory what the reader of the error output has not taken yet, without a limit. */
async function drained(): Promise<void> {
  const { process } = globalThis as { process?: { stderr?: Output } };
  const output = process?.stderr;
  if (output?.writableNeedDrain !== true) return;
  // One that is closed never drains.
  await new Promise<void>((resolve) => {
    output.once?.("drain", resolve);
    output.once?.("close", resolve);
  });
}

class Log {
  #place: LogPlace = platform;
  readonly #waiting: LogRecord[] = [];
  /** How many are being written. */
  #writing = 0;
  #isBusy = false;
  #lost = 0;
  #idle: (() => void)[] = [];

  /** Says where all records of this program go from now on. Until then, they go where the platform shows errors. */
  to(place: LogPlace): void {
    this.#place = place;
  }

  /**
   * Records what changed.
   *
   * ```ts
   * log.info("sync", "it caught up", { with: { changes: 3 }, private: { folder } });
   * ```
   */
  info<S extends string>(from: string, says: Constant<S>, details?: RecordDetails): void {
    this.#add("info", from, says, details);
  }

  /** Records what went wrong and can pass by itself. */
  warning<S extends string>(from: string, says: Constant<S>, details?: RecordDetails): void {
    this.#add("warning", from, says, details);
  }

  /** Records what somebody has to repair. */
  error<S extends string>(from: string, says: Constant<S>, details?: RecordDetails): void {
    this.#add("error", from, says, details);
  }

  /** Waits until everything is written, before the program ends. Returns whether it is. */
  async flush(within: number): Promise<boolean> {
    checkTime("within", within);
    if (!this.#isBusy) return true;
    const waited = new AbortController();
    const idle = new Promise<true>((resolve) => this.#idle.push(() => resolve(true)));
    const isWritten = await Promise.race([idle, sleep(within, waited.signal).then(() => false)]);
    waited.abort();
    return isWritten;
  }

  #add(level: Level, from: string, says: string, details: RecordDetails = {}): void {
    // Somebody asked for that.
    if (details.failure?.kind === "cancelled") return;
    if (this.#waiting.length + this.#writing >= MOST) {
      this.#lost++;
      return;
    }
    if (this.#lost > 0) this.#waiting.push(this.#losses());
    this.#waiting.push(recordOf({ at: Date.now(), level, from, says, ...details }));
    if (this.#isBusy) return;
    this.#isBusy = true;
    // Not at once, because whoever records is in the middle of something.
    void Promise.resolve().then(() => this.#write());
  }

  #losses(): LogRecord {
    const count = this.#lost;
    this.#lost = 0;
    return { at: Date.now(), level: "warning", from: "log", says: "records were lost", with: { count } };
  }

  async #write(): Promise<void> {
    while (this.#waiting.length > 0) {
      const records = this.#waiting.splice(0);
      this.#writing = records.length;
      const isWritten = await this.#put(records);
      // Not after a failure, because this one would fail as well, again and again.
      if (isWritten && this.#waiting.length === 0 && this.#lost > 0) this.#waiting.push(this.#losses());
    }
    this.#writing = 0;
    this.#isBusy = false;
    for (const tell of this.#idle.splice(0)) tell();
  }

  /** Whether the place took any of them. */
  async #put(records: readonly LogRecord[]): Promise<boolean> {
    let lost = records;
    try {
      lost = (await this.#place.write(records)) ?? [];
    } catch {
      // All of them are lost.
    }
    for (const { from, with: values } of lost) {
      this.#lost += from === "log" ? Number(values?.["count"] ?? 1) : 1;
    }
    return lost.length < records.length;
  }
}

/** The log of this program. */
export const log: Log = new Log();

/** Where in the code something went wrong that nobody expected. */
export function placeOf(error: unknown): Values {
  try {
    const cause = error instanceof Failure && error.kind === "broken" ? error.cause : error;
    if (!(cause instanceof Error) || cause instanceof Failure) return {};
    const { stack } = cause;
    return typeof stack === "string" ? { stack } : {};
  } catch {
    // An error can bring a `stack` of its own that fails.
    return {};
  }
}

function recordOf({ at, level, from, says, with: values, private: closed, failure }: LogRecord): LogRecord {
  return {
    at,
    level,
    from,
    says,
    ...(values && Object.keys(values).length > 0 && { with: { ...values } }),
    ...(closed && Object.keys(closed).length > 0 && { private: { ...closed } }),
    ...(failure && { failure: dataOf(failure) }),
  };
}

/** What others may see of a record, such as those who get a report: nothing that can name a person. */
export function shared(record: LogRecord): object {
  const { private: _, failure, ...rest } = record;
  if (!failure) return rest;
  const { kind, attempts, about, code, id } = failure;
  const known = {
    kind,
    attempts,
    ...(about && { about }),
    ...(code !== undefined && { code }),
    ...(id !== undefined && { id }),
  };
  return { ...rest, failure: known };
}

/** Reads one line of a log, or nothing when it is no whole record. */
export function parseRecord(line: string): LogRecord | undefined {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isPlain(data)) return undefined;
  const fields: Record<string, unknown> = { ...data };
  const { at, level, from, says } = fields;
  if (typeof at !== "number" || typeof from !== "string" || typeof says !== "string") return undefined;
  if (level !== "info" && level !== "warning" && level !== "error") return undefined;
  const [values, closed] = [parseValues(fields["with"]), parseValues(fields["private"])];
  return recordOf({
    at,
    level,
    from,
    says,
    with: values,
    private: closed,
    failure: parseFailure(fields["failure"]),
  });
}
