/** Bundles the Electron example, and the program that drives it in a test, into `build/window`. */
import { copyFileSync, mkdirSync } from "node:fs";

import type { RolldownOptions } from "rolldown";

const dir = "build/window";
mkdirSync(dir, { recursive: true });
copyFileSync("examples/window/page.html", `${dir}/page.html`);

const bundles: RolldownOptions[] = [
  {
    input: { main: "examples/window/main.ts", drive: "test/window/drive.ts" },
    platform: "node",
    external: ["electron"],
    output: { dir, format: "esm", entryFileNames: "[name].mjs", chunkFileNames: "[name].mjs" },
  },
  {
    input: "examples/window/preload.ts",
    platform: "node",
    external: ["electron"],
    output: { dir, format: "cjs", entryFileNames: "preload.cjs" },
  },
  { input: "examples/window/page.ts", platform: "browser", output: { dir, format: "esm" } },
];
export default bundles;
