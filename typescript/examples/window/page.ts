import { Failure, type View, view, work } from "@okisdev/foundation";
import type { Bridge } from "@okisdev/foundation/electron/preload";
import { connect } from "@okisdev/foundation/electron/window";

import type { AppCalls } from "./calls.ts";

const app = connect<AppCalls>((window as unknown as { app: Bridge }).app);
const list = document.querySelector<HTMLElement>("#folders")!;
const form = document.querySelector<HTMLFormElement>("#add")!;
const answer = document.querySelector<HTMLOutputElement>("#answer")!;

let shown: View<string[]> = view.on(view.off("not asked yet"), Date.now() + 20_000);

function show(next: View<string[]>): void {
  shown = next;
  list.dataset["state"] = shown.state;
  list.textContent = view.match(shown, {
    off: ({ reason }) => `Nothing here: ${reason}`,
    loading: () => "Loading",
    ready: ({ value }) => value.join(", "),
    stale: ({ value, reason }) => `${value.join(", ")} (not up to date: ${reason})`,
    failed: ({ reason }) => `It did not work: ${reason}`,
  });
}

/** Follows the folders. A page that is loaded again begins with what is true now. */
const following = work({ quiet: 30_000, restarts: Infinity }, async ({ signal, alive }) => {
  let seen: number | undefined;
  while (!signal.aborted) {
    const next = await app("folders.follow", { input: seen, within: 20_000, signal });
    alive();
    seen = next.number;
    show(next.value);
  }
});
following.subscribe((status) => {
  if (status.state === "waiting")
    show(view.settle(shown, { failure: new Failure("unavailable", status.reason) }));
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
    answer.textContent = Failure.from(error).message;
  }
});
