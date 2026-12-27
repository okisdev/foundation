/** Starts the Electron example with `drive.ts` at the wheel, without a window that anyone sees. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { program } from "@okisdev/foundation/node";

const electron: string = createRequire(import.meta.url)("electron");
const data = await mkdtemp(join(tmpdir(), "foundation-window-"));
const args = ["build/window/drive.mjs", "--hidden", "--lang=en", `--user-data-dir=${data}`];
// The sandbox of Chromium needs rights that a container or a runner does not give.
if (process.platform === "linux") args.push("--no-sandbox");
const hidden = process.platform === "linux" && !process.env["DISPLAY"];

try {
  const output = await program(
    hidden ? "xvfb-run" : electron,
    hidden ? ["--auto-servernum", electron, ...args] : args,
    { within: 300_000, limit: 1024 * 1024, grants: ["DISPLAY"] },
  );
  const steps = output.text().trim();
  console.log(steps);
  if (!steps.endsWith("window: ok")) throw new Error("it ended before its last step");
  const { data: wanted } = JSON.parse(await readFile(join(data, "wanted.json"), "utf8"));
  if (wanted.folders.join() !== "music,films,photos") throw new Error(`it stored ${JSON.stringify(wanted)}`);
} finally {
  await rm(data, { recursive: true, force: true });
}
