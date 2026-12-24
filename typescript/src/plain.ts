/** Compares plain data. Anything else differs unless it is the same object, so that a difference is never missed. */
export function equal(one: unknown, other: unknown): boolean {
  if (Object.is(one, other)) return true;
  if (!isPlain(one) || !isPlain(other) || Array.isArray(one) !== Array.isArray(other)) return false;
  const left = Object.entries(one);
  const right = new Map(Object.entries(other));
  return (
    left.length === right.size && left.every(([key, value]) => right.has(key) && equal(value, right.get(key)))
  );
}

/** A list, or an object without a class, also when it comes from another window. */
export function isPlain(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const kind: unknown = Object.getPrototypeOf(value);
  return Array.isArray(value) || kind === null || Object.getPrototypeOf(kind) === null;
}

/** Makes plain data unchangeable, all the way down. That something is frozen says nothing about what is inside it. */
export function freeze<T>(value: T): T {
  const seen = new Set<unknown>();
  const visit = (one: unknown) => {
    if (!isPlain(one) || seen.has(one)) return;
    seen.add(Object.freeze(one));
    Object.values(one).forEach(visit);
  };
  visit(value);
  return value;
}
