import type { About, Code, FailureData, Kind, Values } from "./failure.ts";

/** The values that a code needs, each a `text` or a `number`. */
type Shape = Readonly<Record<string, "text" | "number">>;
type Declared = Readonly<Record<string, Shape>>;
type ValuesOf<S extends Shape> = { readonly [Name in keyof S]: S[Name] extends "number" ? number : string };

/** The codes of an app. Each one makes what a failure or a view takes. */
export type Codes<C extends Declared> = {
  readonly [Name in keyof C]: Maker<C[Name]>;
};
type Maker<S extends Shape> = ((...values: keyof S extends never ? [] : [ValuesOf<S>]) => Code) & {
  readonly shape: S;
};

type Known = Readonly<Record<string, ((...values: never[]) => Code) & { readonly shape: Shape }>>;

/** One function for each code, with its values. */
export type CodeHandlers<K extends Known, R> = {
  readonly [Name in keyof K]: (values: ValuesOf<K[Name]["shape"]>) => R;
};
/** One function for everything that a failure can mean. */
export type Handlers<K extends Known, R> = Readonly<Record<Kind | About, (failure: FailureData) => R>> & {
  readonly codes: CodeHandlers<K, R>;
};

/**
 * Declares what an app tells people, in one place that its service and its clients share. A code never changes its meaning.
 *
 * ```ts
 * const told = codes({ folder_exists: { name: "text" }, signed_out: {} });
 * throw new Failure("refused", "it is there already", told.folder_exists({ name: "music" }));
 * ```
 */
export function codes<const C extends Declared>(declared: C): Codes<C> {
  const makers = Object.entries(declared).map(([code, shape]) => [
    code,
    Object.assign((values?: Values): Code => (values ? { code, with: values } : { code }), { shape }),
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it has one maker for each code, which no type of the language follows
  return Object.fromEntries(makers) as Codes<C>;
}

/**
 * Finds the words for a failure: those of its code when this app knows it, otherwise what it is about, otherwise its kind. It does not compile when one is missing.
 *
 * ```ts
 * const text = meaning(failure, told, {
 *   codes: { folder_exists: ({ name }) => t("folderExists", { name }), signed_out: () => t("signedOut") },
 *   denied: () => t("denied"),
 *   busy: () => t("busy"),
 *   timeout: () => t("timeout"),
 *   unavailable: () => t("unavailable"),
 *   refused: () => t("refused"),
 *   too_large: () => t("tooLarge"),
 *   broken: () => t("broken"),
 *   cancelled: () => t("cancelled"),
 * });
 * ```
 */
export function meaning<K extends Known, R>(failure: FailureData, known: K, handlers: Handlers<K, R>): R {
  const { code, with: values } = failure;
  const found = code === undefined ? undefined : find({ code, with: values }, known, handlers.codes);
  return found ? found() : handlers[failure.about ?? failure.kind](failure);
}

/** The words for a code alone, such as that of a view that is `off`, or nothing when this app does not know it. */
export function codeMeaning<K extends Known, R>(
  code: Code,
  known: K,
  handlers: CodeHandlers<K, R>,
): R | undefined {
  return find(code, known, handlers)?.();
}

function find<K extends Known, R>(
  { code, with: values = {} }: Code,
  known: K,
  handlers: CodeHandlers<K, R>,
): (() => R) | undefined {
  if (!Object.hasOwn(known, code)) return undefined;
  const isWhole = Object.entries(known[code]!.shape).every(
    ([name, type]) =>
      Object.hasOwn(values, name) && typeof values[name] === (type === "text" ? "string" : type),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the shape was just compared
  return isWhole ? () => handlers[code]!(values as never) : undefined;
}
