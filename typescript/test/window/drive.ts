/** Uses the Electron example like a person, in real windows, and takes its pages away. */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { call, Failure, work } from "@okisdev/foundation";
import { pageOf } from "@okisdev/foundation/electron/main";
import { app, BrowserWindow, type WebContents } from "electron";

const TEXT =
  "document.querySelector('#folders').textContent + ' | ' + document.querySelector('#answer').textContent";

async function until(what: string, holds: () => Promise<boolean> | boolean): Promise<void> {
  const look = async () => {
    if (!(await holds())) throw new Failure("unavailable", "not yet");
  };
  // A page that just crashed never answers, so each look has a deadline of its own.
  await call(what, { within: 60_000, attempts: 1000 }, () =>
    call(what, { within: 1000 }, look).catch((error: unknown) => {
      throw new Failure("unavailable", Failure.from(error).reason);
    }),
  );
  console.log(what);
}

const says = (page: WebContents, words: string) => async () =>
  String(await page.executeJavaScript(TEXT)).includes(words);

const add = (page: WebContents, name: string) =>
  page.executeJavaScript(
    `document.querySelector('input').value = ${JSON.stringify(name)}; document.querySelector('button').click();`,
  );

async function drive(): Promise<void> {
  await import("../../examples/window/main.ts");
  const [window] = BrowserWindow.getAllWindows();
  const page = window!.webContents;
  await until("the page says why it is empty", says(page, "No folder was added yet"));

  await add(page, "music");
  await until("a folder that is added is shown", says(page, "music | Saved music"));
  await until("and it is there", () => existsSync(join(app.getPath("userData"), "folders/music")));

  await Promise.all([add(page, "films"), add(page, "photos")]);
  await until("two that are added at the same moment are both kept", says(page, "music, films, photos"));

  await add(page, "../outside");
  await until("a name that leads out is refused in words", says(page, "cannot be the name of a folder"));

  page.forcefullyCrashRenderer();
  await until("a page that crashed is back with what is true now", says(page, "music, films, photos | "));

  const preload = join(import.meta.dirname, "preload.cjs");
  const stranger = new BrowserWindow({ show: false, webPreferences: { preload } });
  await stranger.loadFile(join(import.meta.dirname, "page.html"));
  await add(stranger.webContents, "strange");
  await until("another page may not call", says(stranger.webContents, "That is not possible"));
  stranger.destroy();

  const hanging = new BrowserWindow({ show: false });
  const load = () => hanging.loadURL("data:text/html,<title>fresh</title>");
  // A busy machine can need longer than that to load a page, which is a restart and no failure here.
  const worker = work(
    "hanging",
    { quiet: 1500, restarts: 100 },
    pageOf(hanging.webContents, { load, every: 300 }),
  );
  await until("a page is loaded", () => hanging.webContents.getTitle() === "fresh");
  const restarts = () => ("restarts" in worker.status ? worker.status.restarts : 0);
  const before = restarts();
  hanging.webContents.executeJavaScript("document.title = 'hanging'; for (;;) {}").catch(() => {});
  await until("a page that hangs is ended", () => restarts() > before);
  await until(
    "and loaded again",
    async () => (await hanging.webContents.executeJavaScript("document.title")) === "fresh",
  );
  hanging.destroy();
  await until("work on a closed window is done", () => worker.status.state === "done");

  console.log("window: ok");
  window!.close();
}

drive().catch((error: unknown) => {
  // oxlint-disable-next-line no-restricted-properties -- somebody watches this test
  console.error(error);
  app.exit(1);
});
