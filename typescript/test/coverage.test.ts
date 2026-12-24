import { readdirSync, readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { groupsOf, UNSUPPORTED } from "./standard.ts";

test("every group of the standard is run, or says why it cannot be", () => {
  const folder = new URL("../../standard/", import.meta.url);
  const groups = readdirSync(folder)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.replace(".json", ""))
    // The shared workflows implement `ci` for every language, and `scripts/ci.mjs` runs its cases.
    .filter((boundary) => boundary !== "ci")
    .flatMap((boundary) => Object.keys(groupsOf(boundary)).map((group) => `${boundary}.${group}`));
  const tests = readdirSync(new URL(".", import.meta.url))
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n");
  const run = [...tests.matchAll(/^\s*cases(?:<\w+>)?\(\s*"(\w+)",\s*"(\w+)"/gm)].map(
    ([, boundary, group]) => `${boundary}.${group}`,
  );
  const [cases, whole] = [true, false].map((one) =>
    Object.keys(UNSUPPORTED).filter((name) => name.includes("/") === one),
  );
  expect(new Set([...run, ...whole!])).toEqual(new Set(groups));
  for (const name of cases!) {
    const [, boundary, group, id] = name.match(/^(\w+)\.(\w+)\/(.+)$/)!;
    expect(groupsOf(boundary!)[group!]?.map((one) => one.id)).toContain(id);
  }
});
