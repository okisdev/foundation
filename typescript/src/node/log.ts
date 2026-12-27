import { appendFile, mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

import { checkCount } from "../call.ts";
import { type LogPlace, type LogRecord, parseRecord, shared } from "../log.ts";
import { hasCode, replace } from "./file.ts";

export interface FileLogOptions {
  /** The largest size of the log in bytes. When it is full, the older half goes. A record that is larger than half of it is lost. */
  size: number;
}

/**
 * Keeps the records of one program in a file that only its owner can read. The older half is in a second one beside it, called `.old`.
 *
 * ```ts
 * const kept = fileLog(join(home, "app.log"), { size: 4 * 1024 * 1024 });
 * log.to(kept);
 * ```
 */
export function fileLog(path: string, { size }: FileLogOptions): FileLog {
  checkCount("size", size);
  return new FileLog(path, size);
}

export class FileLog implements LogPlace {
  readonly #path: string;
  readonly #half: number;
  #isWhole = false;
  /** One step after another, so that nobody reads while the files change places. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(path: string, size: number) {
    this.#path = path;
    this.#half = Math.floor(size / 2);
  }

  write(records: readonly LogRecord[]): Promise<number> {
    return this.#next(async () => {
      if (!this.#isWhole) {
        for (const path of [`${this.#path}.old`, this.#path]) await shorten(path, this.#half);
      }
      const cut = this.#isWhole ? "" : await this.#cut();
      let length = (await sizeOf(this.#path)) + cut.length;
      let lost = 0;
      let waiting: Buffer[] = [Buffer.from(cut)];
      for (const record of records) {
        const line = Buffer.from(`${JSON.stringify(record)}\n`);
        if (line.length > this.#half) {
          lost++;
          continue;
        }
        if (length + line.length > this.#half) {
          await append(this.#path, Buffer.concat(waiting));
          await rename(this.#path, `${this.#path}.old`);
          waiting = [];
          length = 0;
        }
        waiting.push(line);
        length += line.length;
      }
      await append(this.#path, Buffer.concat(waiting));
      this.#isWhole = true;
      return lost;
    }).catch((error: unknown) => {
      // The last line can have been written in part.
      this.#isWhole = false;
      throw error;
    });
  }

  /** Everything that was recorded and is still there, the oldest first. */
  records(): Promise<LogRecord[]> {
    return this.#next(async () => {
      const texts = [await textOf(`${this.#path}.old`), await textOf(this.#path)];
      return texts.flatMap((text) => text.split("\n").flatMap((line) => parseRecord(line) ?? []));
    });
  }

  /** The same for a report that a person sends, one JSON object in each line, without anything that can name a person. */
  async shared(): Promise<string> {
    return (await this.records()).map((record) => `${JSON.stringify(shared(record))}\n`).join("");
  }

  /** The end of a line that was cut off, so that the next one stands by itself. */
  async #cut(): Promise<string> {
    const length = await sizeOf(this.#path);
    if (length === 0) return "";
    await using file = await open(this.#path, "r");
    const { buffer } = await file.read(Buffer.alloc(1), 0, 1, length - 1);
    return buffer.toString() === "\n" ? "" : "\n";
  }

  #next<T>(step: () => Promise<T>): Promise<T> {
    const done = this.#last.then(step);
    this.#last = done.catch(() => {});
    return done;
  }
}

/** Keeps the newest lines that fit, of a log that had a larger size before. */
async function shorten(path: string, most: number): Promise<void> {
  if ((await sizeOf(path)) <= most) return;
  const end = (await readFile(path)).subarray(-most);
  await replace(path, end.subarray(end.indexOf("\n") + 1));
}

async function append(path: string, bytes: Uint8Array): Promise<void> {
  const write = () => appendFile(path, bytes, { mode: 0o600 });
  await write().catch(async (error: unknown) => {
    if (!hasCode(error, "ENOENT")) throw error;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await write();
  });
}

async function sizeOf(path: string): Promise<number> {
  return stat(path).then(({ size }) => size, unlessMissing(0));
}

async function textOf(path: string): Promise<string> {
  return readFile(path, "utf8").catch(unlessMissing(""));
}

function unlessMissing<T>(value: T): (error: unknown) => T {
  return (error) => {
    if (hasCode(error, "ENOENT")) return value;
    throw error;
  };
}
