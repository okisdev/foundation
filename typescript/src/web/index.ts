/**
 * What work in a page can need.
 *
 * @module
 */
import { type Need, need } from "../need.ts";

/** A network. A page that has one can still fail to reach a server, and that is a failure of the call. */
export function network(): Need {
  return need(
    "no network",
    () => navigator.onLine,
    (listener) => {
      addEventListener("online", listener);
      addEventListener("offline", listener);
      return () => {
        removeEventListener("online", listener);
        removeEventListener("offline", listener);
      };
    },
  );
}

/** Someone who can see the page. A browser slows down the timers of a page in the background, so work there falls silent. */
export function visible(): Need {
  return need(
    "the page is in the background",
    () => document.visibilityState === "visible",
    (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
  );
}
