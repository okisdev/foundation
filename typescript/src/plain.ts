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

function isPlain(value: unknown): value is object {
  if (typeof value !== "object" || value === null) return false;
  const kind: unknown = Object.getPrototypeOf(value);
  return Array.isArray(value) || kind === Object.prototype || kind === null;
}

/** What is frozen all the way down. That something is frozen says nothing about what is inside it. */
const frozen = new WeakSet<object>();

/** Makes plain data unchangeable, all the way down. */
export function freeze<T>(value: T): T {
  if (isPlain(value) && !frozen.has(value)) {
    frozen.add(Object.freeze(value));
    for (const inner of Object.values(value)) freeze(inner);
  }
  return value;
}
