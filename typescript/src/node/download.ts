import { createHash } from "node:crypto";

import { checkCount } from "../call.ts";
import { Failure } from "../failure.ts";
import { pieces, tooLarge } from "../lines.ts";
import { open, type SendOptions } from "../request.ts";
import { put } from "./file.ts";

export interface SaveOptions extends Pick<SendOptions, "signal"> {
  /** The longest it may send nothing, in milliseconds. */
  quiet: number;
  /** The largest file to accept, in bytes. */
  limit: number;
  /** The digest of the file in hexadecimal, or `null` when nobody has said what it is. */
  sha256: string | null;
}

/**
 * Loads a file that can be larger than the memory. It takes its place when all of it is there and its digest is right, and not before.
 *
 * ```ts
 * await download("https://example.com/model.bin", "model.bin", { quiet: 30_000, limit: 2 ** 31, sha256 });
 * ```
 */
export async function download(
  url: string | URL,
  path: string,
  options: SendOptions & SaveOptions,
): Promise<void> {
  const { host, body, signal, hangUp } = await open(url, options.quiet, options);
  try {
    await save(body ?? new Blob().stream(), path, { ...options, signal });
  } catch (error) {
    throw Failure.from(error).by(host, 1);
  } finally {
    hangUp();
  }
}

/** Does the same with something that arrives in another way, such as out of an archive. */
export async function save(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  path: string,
  { quiet, limit, sha256, signal }: SaveOptions,
): Promise<void> {
  checkCount("limit", limit, 0);
  // A stream of Node that fails before anyone reads it would end the program.
  if ("on" in stream && typeof stream.on === "function") stream.on("error", () => {});
  const chunks = pieces(stream, quiet, signal);
  try {
    await put(path, undefined, async (file) => {
      const digest = createHash("sha256");
      let size = 0;
      for await (const chunk of chunks) {
        size += chunk.byteLength;
        if (size > limit) throw tooLarge("file", limit);
        digest.update(chunk);
        await file.writeFile(chunk);
      }
      const found = digest.digest("hex");
      if (sha256 !== null && found !== sha256.toLowerCase()) {
        throw new Failure("broken", `its digest is ${found}, not ${sha256}`);
      }
    });
  } catch (error) {
    // What the stream did is a failure already. The rest is about the file.
    throw error instanceof Failure ? error : Failure.from(error).by(path, 1);
  } finally {
    await letGo(stream);
  }
}

/** Its sender hears that nobody reads it, also when nobody ever began to. */
async function letGo(stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>): Promise<void> {
  if ("destroy" in stream && typeof stream.destroy === "function") stream.destroy();
  else if ("cancel" in stream) await stream.cancel().catch(() => {});
}
