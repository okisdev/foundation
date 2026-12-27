import { codes, type Numbered, type View } from "@okisdev/foundation";

/** What the app tells a person. The page finds the words, because it knows the language. */
export const told = codes({ no_folders: {}, bad_name: { name: "text" } });

/** What the page can ask the app to do. Both sides are typed by it. */
export interface AppCalls {
  /** The folders that are there, as soon as they are other ones than the page has seen. */
  "folders.follow": (seen: number | undefined) => Numbered<View<string[]>>;
  /** Saves that this folder should be there too. */
  "folders.add": (name: string) => void;
}
