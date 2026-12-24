import { expect, test } from "vitest";

import { backoff } from "../src/backoff.ts";

test.each([
  [1, 100],
  [2, 200],
  [3, 400],
  [7, 5000],
  [2000, 5000],
])("after %s failures the wait is at most %s ms, at least half of it, and differs", (failures, full) => {
  const waits = Array.from({ length: 200 }, () => backoff(failures, 5000));
  expect(Math.min(...waits)).toBeGreaterThanOrEqual(full / 2);
  expect(Math.max(...waits)).toBeLessThanOrEqual(full);
  expect(new Set(waits).size).toBeGreaterThan(1);
});
