import type { Format } from "../src/index.ts";

export interface Name {
  name: string;
}

/** The type that every case of `state.file` uses. */
export const FORMAT: Format<Name> = {
  version: 2,
  initial: { name: "new" },
  parse: (data) => {
    const { name } = data as Name;
    if (typeof name !== "string") throw new TypeError("name is not a string");
    return { name };
  },
  steps: { 1: (data) => ({ name: (data as { title: string }).title }) },
};
