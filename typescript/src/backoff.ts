const FIRST = 100;

/** The wait after the given failure in a row: 100 ms doubling up to `longest`, at a random length between half of that and all of it. */
export function backoff(failures: number, longest: number): number {
  const full = Math.min(FIRST * 2 ** (failures - 1), longest);
  return Math.round(full / 2 + (Math.random() * full) / 2);
}
