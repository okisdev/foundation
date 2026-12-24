import type { Numbered, View } from "@okisdev/foundation";

/** What the page can ask the app to do. Both sides are typed by it. */
export interface AppCalls {
  /** The folders that are there, as soon as they are other ones than the page has seen. */
  "folders.follow": (seen: number | undefined) => Numbered<View<string[]>>;
  /** Saves that this folder should be there too. */
  "folders.add": (name: string) => void;
}
