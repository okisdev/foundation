/** Everything that tells one thing apart from another. */
export interface Identity {
  /** The parts that describe it, such as a port and a model. */
  parts: Readonly<Record<string, string>>;
  /** The part that is unique, such as a serial number, when it has one. An empty one counts as none. */
  unique?: string;
}

/** Whether a thing that is seen now is the one that is remembered. `unsure` is not `same`: ask again. */
export type Match = "same" | "different" | "unsure";

/** Compares what is remembered with what is seen. */
export function compare(remembered: Identity, seen: Identity): Match {
  const names = new Set([...Object.keys(remembered.parts), ...Object.keys(seen.parts)]);
  for (const name of names) {
    if (remembered.parts[name] !== seen.parts[name]) return "different";
  }
  if (!remembered.unique || !seen.unique) return "unsure";
  return remembered.unique === seen.unique ? "same" : "different";
}
