import { readFileSync } from "node:fs";

import { expect, test, vi } from "vitest";

import { type About, Failure, type FailureData, type Kind, type Values } from "../src/index.ts";

interface Named {
  id: string;
  rule: string;
  says: string;
}

export interface ExpectedFailure {
  kind: Kind;
  reason?: string;
  peer?: string;
  about?: About;
  code?: string;
  with?: Values;
}

/** The groups and cases that Node cannot run, with the reason. */
export const UNSUPPORTED: Readonly<Record<string, string>> = {
  "work.worker/forced-to-stop": "JavaScript cannot end a function that ignores its signal",
  "work.worker/owner-gone-ignored": "JavaScript cannot end a function that ignores its signal",
  "work.worker/rests-by-force": "JavaScript cannot end a function that ignores its signal",
  "identity.caller": "Node does not say which user is at the other end of a local socket",
};

export function groupsOf(boundary: string): Record<string, (Named & Record<string, unknown>)[]> {
  const file = new URL(`../../standard/${boundary}.json`, import.meta.url);
  return JSON.parse(readFileSync(file, "utf8"));
}

/**
 * Runs every case of one group as a test. `fields` names everything the runner checks, so that a field it does not check yet fails the test.
 *
 * With `fields.expect`, the same holds for what is expected.
 */
export function cases<T>(
  boundary: string,
  group: string,
  fields: { case: readonly string[]; expect?: readonly string[] },
  run: (given: T) => Promise<void> | void,
  timeout?: number,
): void {
  const list = (groupsOf(boundary)[group] ?? []).filter(
    ({ id }) => !UNSUPPORTED[`${boundary}.${group}/${id}`],
  );
  test(`${boundary}.${group} has cases`, () => expect(list).not.toHaveLength(0));
  test.each(list)(
    "$rule $id: $says",
    async ({ id: _, rule: __, says: ___, ...given }) => {
      only(given, [...fields.case, "expect"]);
      if (fields.expect) only(given.expect as object, fields.expect);
      await run(given as T);
    },
    timeout,
  );
}

/** Fails when an object has a field that nobody checks. */
export function only(value: object, known: readonly string[]): void {
  expect(Object.keys(value).filter((key) => !known.includes(key))).toEqual([]);
}

export function expectFailure(error: unknown, expected: ExpectedFailure | undefined): void {
  if (!expected) {
    expect(error).toBeUndefined();
    return;
  }
  expect(error).toBeInstanceOf(Failure);
  expectData(error as Failure, expected);
}

export function expectData(failure: FailureData, expected: ExpectedFailure): void {
  only(expected, ["kind", "reason", "peer", "about", "code", "with"]);
  expect(failure.kind).toBe(expected.kind);
  if (expected.reason) expect(failure.reason).toContain(expected.reason);
  if (expected.peer !== undefined) expect(failure.peer).toBe(expected.peer);
  expect(failure.about).toBe(expected.about);
  expect(failure.code).toBe(expected.code);
  expect(failure.with).toEqual(expected.with);
}

/** The clock counts whole milliseconds. */
export function expectTook(actual: number, expected: readonly [number, number] | undefined): void {
  if (!expected) return;
  expect(actual).toBeGreaterThanOrEqual(expected[0] - 1);
  expect(actual).toBeLessThanOrEqual(expected[1] + 2);
}

/** What a promise came to, with the time it took on the clock in use. A step that begins with something slow, such as starting a program, is counted from its beginning. */
export async function outcome<T>(
  step: Promise<T> | (() => Promise<T>),
): Promise<{ value?: T; error?: unknown; took: number }> {
  const started = performance.now();
  try {
    const value = await (typeof step === "function" ? step() : step);
    return { value, took: performance.now() - started };
  } catch (error) {
    return { error, took: performance.now() - started };
  }
}

/** Runs a promise on the virtual clock until it settles. */
export async function onVirtualClock<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const watched = promise.finally(() => (settled = true));
  watched.catch(() => {});
  for (let passed = 0; !settled && passed < 600_000; passed += 10) {
    await vi.advanceTimersByTimeAsync(10);
  }
  return watched;
}
