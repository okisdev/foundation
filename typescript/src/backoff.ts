const FIRST = 100;

/** The wait after the given failure in a row: `first` doubling up to `longest`, at a random length between half of that and all of it. */
export function backoff(failures: number, longest: number, first: number = FIRST): number {
  const full = Math.min(first * 2 ** (failures - 1), longest);
  return Math.round(full / 2 + (Math.random() * full) / 2);
}
