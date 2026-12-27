import { randomUUID } from "node:crypto";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import { Failure } from "../failure.ts";
import type { Slot } from "../state.ts";

const PRIVATE = 0o600;

/** A file that holds one stored value. */
export function fileSlot(path: string): Slot {
  return {
    name: path,
    read: async () => {
      const bytes = await readFile(path).catch((error: unknown) => {
        if (hasCode(error, "ENOENT")) return null;
        throw error;
      });
      return bytes && textOf(bytes);
    },
    write: (text) => put(path, PRIVATE, (file) => file.writeFile(text)),
    setAside: async () => {
      const target = await behind(path);
      let number = 1;
      while (await isTaken(`${target}.unreadable-${number}`)) number++;
      const aside = `${target}.unreadable-${number}`;
      await rename(target, aside);
      return aside;
    },
  };
}

/**
 * Replaces a file completely or not at all, for a format that is not a store. It keeps the permissions it has, and a new one can be read by its owner only.
 *
 * The content goes to a new file beside it, reaches the disk, and takes its name.
 */
export async function replace(path: string, content: string | Uint8Array): Promise<void> {
  await put(path, undefined, (file) => file.writeFile(content));
}

/** Writes a new file beside the one at `path` and gives it that name once `write` is done. Without a mode it gets the one of the file before. */
export async function put(
  path: string,
  mode: number | undefined,
  write: (file: FileHandle) => Promise<void>,
): Promise<void> {
  const target = await behind(path);
  const folder = dirname(target);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await using entry = await open(folder, "r");
  const next = `${target}.${randomUUID()}.new`;
  const file = await open(next, "wx", PRIVATE);
  try {
    try {
      await write(file);
      const wanted = mode ?? (await modeOf(target));
      if (wanted !== PRIVATE) await file.chmod(wanted);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(next, target);
  } catch (error) {
    await rm(next, { force: true }).catch(() => {});
    throw error;
  }
  // From here on the new content is in place. Without this, a lost battery can bring the old one back, whole.
  await entry.sync().catch(() => {});
}

async function modeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).mode & 0o777;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return PRIVATE;
    throw error;
  }
}

/** The file a link leads to, even when that file does not exist yet. */
async function behind(path: string): Promise<string> {
  // No system follows more of them.
  const mostLinks = 40;
  let file = await inRealFolder(path);
  for (let links = 0; links <= mostLinks; links++) {
    const next = await readlink(file).catch((error: unknown) => {
      // It is there and no link, or it is not there.
      if (hasCode(error, "EINVAL") || hasCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (next === undefined) return file;
    file = await inRealFolder(isAbsolute(next) ? next : `${dirname(file)}/${next}`);
  }
  throw new Failure("refused", "its links lead nowhere");
}

/** `..` after a link starts at the folder it leads to, and only the system knows which one that is. */
async function inRealFolder(path: string): Promise<string> {
  const folder = dirname(path);
  const real = await realpath(folder).catch((error: unknown) => {
    // What does not exist yet has a place in what does. Out of a folder that does not exist, no way leads anywhere.
    if (hasCode(error, "ENOENT") && basename(folder) !== "..") return inRealFolder(folder);
    throw error;
  });
  return join(real, basename(path));
}

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** A link that leads nowhere takes a name, too. */
async function isTaken(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

function textOf(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Failure("broken", "it is not text", { cause: error });
  }
}
