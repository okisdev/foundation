/** Saves one value after another until it is killed. */
import { openStore } from "../src/index.ts";
import { fileSlot } from "../src/node/index.ts";
import { FORMAT } from "./name.ts";

const [path, letters] = process.argv.slice(2);
const store = await openStore(fileSlot(path!), FORMAT);
for (;;) {
  for (const letter of ["a", "b"]) {
    await store.set({ name: letter.repeat(Number(letters)) });
  }
}
