import { expect, vi } from "vitest";

import { compare, type Identity, type Match } from "../src/index.ts";
import { program } from "../src/node/index.ts";
import { cases, expectFailure, outcome } from "./standard.ts";

interface MatchCase {
  remembered: Identity;
  seen: Identity;
  expect: Match;
}

cases<MatchCase>(
  "identity",
  "match",
  { case: ["remembered", "seen"] },
  ({ remembered, seen, expect: expected }) => {
    expect(compare(remembered, seen)).toBe(expected);
  },
);

interface ProgramCase {
  parent: Record<string, string>;
  grants: string[];
  prints: string;
  expect: { sees: boolean };
}

cases<ProgramCase>(
  "identity",
  "program",
  { case: ["parent", "grants", "prints"], expect: ["sees"] },
  async ({ parent, grants, prints, expect: expected }) => {
    for (const [name, value] of Object.entries(parent)) vi.stubEnv(name, value);
    const { value, error } = await outcome(
      program("printenv", [prints], { within: 10_000, limit: 1024, grants }),
    );
    vi.unstubAllEnvs();
    expect(value?.text()).toBe(expected.sees ? parent[prints] : undefined);
    expectFailure(error, expected.sees ? undefined : { kind: "refused" });
  },
);
