// Opens links between programs in different languages. The cases of the standard prove each end against a script, and this proves the ends against each other.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { openLink } from "../typescript/dist/index.js";
import { program, talk } from "../typescript/dist/node/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rust = join(root, "rust/target/debug/examples/link");
const within = 20_000;
const limit = 1024 * 1024;

const ends = { rust: [rust, "answer"] };
if (process.platform === "darwin") {
  const folder = await program("xcrun", ["swift", "build", "--show-bin-path"], { within, limit, directory: root });
  ends.swift = [join(folder.text(), "Helper"), "talk"];
}
for (const [path] of Object.values(ends)) assert(existsSync(path), `${path} is not built`);

for (const [language, [path, ...args]] of Object.entries(ends)) {
  const { promise: told, resolve } = Promise.withResolvers();
  const terms = { peer: language, versions: [2, 3], within, quiet: within, catchUp: null, answer: null, news: resolve };
  const link = await openLink(talk(path, args, { limit }), terms);
  assert.equal(link.version, 2);
  assert.equal(await told, "ready");
  const question = "é🙂漢".repeat(10_000);
  assert.deepEqual(await link.ask(question, { within }), { heard: question });
  await assert.rejects(link.ask("secret", { within }), { kind: "refused", about: "denied" });
  await assert.rejects(link.ask("die", { within }), { kind: "unavailable", reason: "no memory left" });

  const output = await program(rust, ["ask", path, ...args], { within, limit });
  assert.equal(output.text(), '{"heard":"é🙂漢"} "ready"');
  console.log(`typescript and rust talk to ${language}`);
}
