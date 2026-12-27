/**
 * A small Electron app with every boundary in it. It keeps a list of folders in existence and shows it in a window.
 *
 * What is wanted is stored first, supervised work makes it true, and the page follows what came of it.
 * Run it with `pnpm example-window`.
 */
import { mkdir, readdir, rmdir } from "node:fs/promises";
import { join } from "node:path";

import { Failure, Latest, log, openStore, type View, view, work, type World } from "@okisdev/foundation";
import { awake, pageOf, serve } from "@okisdev/foundation/electron/main";
import { fileLog, fileSlot } from "@okisdev/foundation/node";
import { app, BrowserWindow, ipcMain, powerMonitor } from "electron";

import { type AppCalls, told } from "./calls.ts";

interface Wanted {
  folders: string[];
}

/** A name comes from a page or a file, so it is checked before it becomes a path. */
function nameOf(input: unknown): string {
  if (typeof input === "string" && /^[\w -]{1,40}$/.test(input)) return input;
  const name = String(input).slice(0, 40);
  throw new Failure("refused", "it cannot be the name of a folder", told.bad_name({ name }));
}

const FORMAT = {
  version: 1,
  initial: { folders: [] } as Wanted,
  parse: (data: unknown): Wanted => {
    const { folders } = data as Wanted;
    if (!Array.isArray(folders)) throw new TypeError("folders is not a list");
    return { folders: folders.map(nameOf) };
  },
};

await app.whenReady();
const data = app.getPath("userData");
const home = join(data, "folders");
log.to(fileLog(join(data, "folders.log"), { size: 1024 * 1024 }));
const store = await openStore(fileSlot(join(data, "wanted.json")), FORMAT);

const folders: World<true> = {
  list: async () => {
    await mkdir(home, { recursive: true });
    const entries = await readdir(home, { withFileTypes: true });
    return new Map(entries.filter((one) => one.isDirectory()).map(({ name }) => [name, true as const]));
  },
  apply: (name) => mkdir(join(home, name)).then(() => {}),
  remove: (name) => rmdir(join(home, name)),
};

const wanted = new Latest(store.value);
const shown = new Latest<View<string[]>>(view.off(told.no_folders()));

/** Makes the stored wish true, when it changes and every five seconds, and says what came of it. */
const keeper = work("folders", { quiet: 15_000, needs: [awake(powerMonitor)] }, async ({ signal, alive }) => {
  let seen: number | undefined;
  while (!signal.aborted) {
    alive();
    // What is shown is what this pass made true, also when someone adds a folder meanwhile.
    const { number, value } = await wanted.after(seen, { within: 5000, signal });
    seen = number;
    if (signal.aborted || value.folders.length === 0) continue;
    const loading = view.on(shown.value, Date.now() + 5000);
    try {
      const names = () => new Map(value.folders.map((name) => [name, true as const]));
      const [failure] = (await store.reconcile(names, folders)).values();
      if (failure) throw failure;
      shown.set(view.settle(loading, { value: value.folders }));
    } catch (error) {
      shown.set(view.settle(loading, { failure: Failure.from(error) }));
    }
  }
});

const window = new BrowserWindow({
  show: !app.commandLine.hasSwitch("hidden"),
  webPreferences: { preload: join(import.meta.dirname, "preload.cjs") },
});

serve<AppCalls>(
  ipcMain,
  { from: (frame) => !window.isDestroyed() && frame === window.webContents.mainFrame },
  {
    "folders.follow": {
      parse: (input) => (typeof input === "number" ? input : undefined),
      // It answers well before the page stops waiting, also when nothing changed.
      run: (seen, { remaining, signal }) => shown.after(seen, { within: remaining() / 2, signal }),
    },
    "folders.add": {
      parse: nameOf,
      run: async (name) => {
        await store.update(({ folders: before }) => ({ folders: [...new Set([...before, name])] }));
        wanted.set(store.value);
      },
    },
  },
);

const load = () => window.loadFile(join(import.meta.dirname, "page.html"));
const page = work("page", { quiet: 30_000 }, pageOf(window.webContents, { load, every: 10_000 }));
page.subscribe((status) => {
  if (status.state === "failed") app.exit(1);
});

app.on("window-all-closed", () => {
  void Promise.all([keeper.stop(1000), page.stop(1000)])
    .then(() => log.flush(1000))
    .then(() => app.quit());
});
