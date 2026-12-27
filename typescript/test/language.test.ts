import { expect, test } from "vitest";

import { pickLanguage } from "../src/index.ts";
import { acceptedLanguages } from "../src/service/index.ts";
import { cases } from "./standard.ts";

interface PickCase {
  speaks: [string, ...string[]];
  chosen?: string;
  preferred: string[];
  expect: string;
}

cases<PickCase>(
  "language",
  "pick",
  { case: ["speaks", "chosen", "preferred"] },
  ({ speaks, chosen, preferred, expect: expected }) => {
    expect(pickLanguage(speaks, { chosen, preferred })).toBe(expected);
  },
);

interface AcceptedCase {
  header: string | null;
  expect: string[];
}

cases<AcceptedCase>("language", "accepted", { case: ["header"] }, ({ header, expect: expected }) => {
  expect(acceptedLanguages(header)).toEqual(expected);
});

test("the answer is one of the languages of the app", () => {
  const language: "en" | "de" = pickLanguage(["en", "de"], { preferred: ["de-CH"] });
  expect(language).toBe("de");
  // @ts-expect-error an app speaks at least one language
  expect(pickLanguage([], { preferred: [] })).toBeUndefined();
});
