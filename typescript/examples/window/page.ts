import { Failure, type View, view, work } from "@okisdev/foundation";
import type { Bridge } from "@okisdev/foundation/electron/preload";
import { connect } from "@okisdev/foundation/electron/window";

import type { AppCalls } from "./calls.ts";
import { codeWords, words } from "./words.ts";

const app = connect<AppCalls>((window as unknown as { app: Bridge }).app);
const list = document.querySelector<HTMLElement>("#folders")!;
const form = document.querySelector<HTMLFormElement>("#add")!;
const answer = document.querySelector<HTMLOutputElement>("#answer")!;

let shown: View<string[]> = { state: "loading", until: Date.now() + 20_000 };

function show(next: View<string[]>): void {
  shown = next;
  list.dataset["state"] = shown.state;
  list.textContent = view.match(shown, {
    off: codeWords,
    loading: () => "Loading",
    ready: ({ value }) => value.join(", "),
    stale: ({ value, failure }) => `${value.join(", ")} (${words(failure)})`,
    failed: ({ failure }) => words(failure),
  });
}

/** Follows the folders. A page that is loaded again begins with what is true now. */
const following = work("folders", { quiet: 30_000, restarts: Infinity }, async ({ signal, alive }) => {
  let seen: number | undefined;
  while (!signal.aborted) {
    const next = await app("folders.follow", { input: seen, within: 20_000, signal });
    alive();
    seen = next.number;
    show(next.value);
  }
});
following.subscribe((status) => {
  if (status.state === "waiting") show(view.settle(shown, status));
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = form.querySelector("input")!.value;
  answer.textContent = "Saving";
  try {
    await app("folders.add", { input: name, within: 5000 });
    answer.textContent = `Saved ${name}`;
    form.reset();
  } catch (error) {
    answer.textContent = words(Failure.from(error));
  }
});
