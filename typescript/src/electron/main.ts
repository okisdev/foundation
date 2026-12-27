/**
 * The side of an Electron app that windows call, and the work of keeping a page alive.
 *
 * @module
 */
import type { IpcMain, IpcMainInvokeEvent, Net, PowerMonitor, WebContents, WebFrameMain } from "electron";

import { call, checkTime, sleep } from "../call.ts";
import { Failure } from "../failure.ts";
import { type Need, need, NO_NETWORK } from "../need.ts";
import type { Run } from "../work.ts";
import { CALL, type Calls, CANCEL, type Input, type Output, pack, type Reply } from "./message.ts";

/** How often to look for a network, in milliseconds. */
const LOOK = { online: 10_000, offline: 2000 };

/** What a call gets besides its input. */
export interface Caller {
  /** Ends when the page does not wait any longer: at its deadline, when it cancels, and when it is closed, loaded again, or crashes. */
  signal: AbortSignal;
  /** The time the page still waits. */
  remaining: () => number;
  /** The page that calls. */
  frame: WebFrameMain;
}

export interface Handler<I, O> {
  /** Checks what the page sent, and throws when it has another shape. The `parse` of a schema library fits. */
  parse(input: unknown): I;
  run(input: I, caller: Caller): O | Promise<O>;
}

export type Handlers<C> = { [Name in keyof C]: Handler<Input<C[Name]>, Output<C[Name]>> };

export interface ServeOptions {
  /** Which page may make which call. Compare the frame with the one of a window, because an address is what a page can change. */
  from(frame: WebFrameMain, name: string): boolean;
}

/**
 * Answers the calls of the pages.
 *
 * ```ts
 * serve<AppCalls>(ipcMain, { from: (frame) => frame === window.webContents.mainFrame }, {
 *   "notes.list": { parse: () => undefined, run: () => notes.value },
 * });
 * ```
 */
export function serve<C extends Calls<C>>(ipc: IpcMain, options: ServeOptions, handlers: Handlers<C>): void {
  const known = new Map<unknown, Handler<unknown, unknown>>(Object.entries(handlers));
  const pages = new WeakMap<WebContents, Map<unknown, Running>>();

  const callsOf = (page: WebContents) => {
    const before = pages.get(page);
    if (before) return before;
    const calls = new Map<unknown, Running>();
    const leave = () => calls.forEach(({ over }) => over.abort());
    page.on("destroyed", leave);
    page.on("render-process-gone", leave);
    page.on("did-start-navigation", ({ isMainFrame, isSameDocument, frame }) => {
      if (isSameDocument) return;
      if (isMainFrame) leave();
      else calls.forEach((one) => one.frame === frame?.frameTreeNodeId && one.over.abort());
    });
    pages.set(page, calls);
    return calls;
  };

  const answer = async (
    event: IpcMainInvokeEvent,
    id: unknown,
    name: unknown,
    input: unknown,
    until: unknown,
  ) => {
    const { sender, senderFrame: frame } = event;
    if (typeof name !== "string") throw new Failure("refused", "a call has a name");
    if (!frame || !options.from(frame, name)) throw new Failure("refused", "this page may not call the app");
    const handler = known.get(name);
    if (!handler) throw new Failure("refused", `the app has no call named ${name}`);
    const within = Number(until) - Date.now();
    // The app was busy. The page is told already that this failed, so it must not happen now.
    if (!(within > 0)) throw new Failure("timeout", "it arrived after its deadline");
    const calls = callsOf(sender);
    if (calls.has(id)) throw new Failure("refused", "this call is already running");
    const over = new AbortController();
    calls.set(id, { over, frame: frame.frameTreeNodeId });
    try {
      // Without a name here, a failure gets the one the page uses.
      return await call("", { within, signal: over.signal }, async ({ signal, remaining }) =>
        handler.run(checked(handler, input), { signal, remaining, frame }),
      );
    } finally {
      calls.delete(id);
    }
  };

  ipc.handle(CALL, async (event, id, name, input, until): Promise<Reply> => {
    try {
      return { value: await answer(event, id, name, input, until) };
    } catch (error) {
      return pack(error);
    }
  });
  ipc.on(CANCEL, ({ sender, senderFrame }, id) => {
    const running = pages.get(sender)?.get(id);
    if (running && running.frame === senderFrame?.frameTreeNodeId) running.over.abort();
  });
}

interface Running {
  over: AbortController;
  /** The frame that waits, by the number it keeps when it navigates. */
  frame: number;
}

function checked<I>(handler: Handler<I, unknown>, input: unknown): I {
  try {
    return handler.parse(input);
  } catch (error) {
    const { reason, code, with: values } = Failure.from(error);
    throw new Failure("refused", `the input has another shape: ${reason}`, {
      code,
      with: values,
      cause: error,
    });
  }
}

export interface PageOptions {
  /** Loads the page. */
  load: () => Promise<void>;
  /** How often to ask the page for a sign of life, in milliseconds. Shorter than the silence the owner of the work accepts. */
  every: number;
}

/**
 * The work of keeping the page of a window alive. Without it, a page that crashes leaves an empty window, and one that hangs stays that way.
 *
 * The work is done when the window is closed. A page that is stopped in the developer tools counts as alive. One that shows `alert` or `confirm` looks like one that hangs, so ask with a dialog of your own.
 *
 * ```ts
 * const load = () => window.loadURL(address);
 * const page = work("page", { quiet: 30_000 }, pageOf(window.webContents, { load, every: 10_000 }));
 * ```
 */
export function pageOf(page: WebContents, { load, every }: PageOptions): (run: Run) => Promise<void> {
  checkTime("every", every);
  /** The last question that the page did not answer yet. An answer to an earlier one does not count. */
  let owing: symbol | undefined;
  /** Asks, and returns how to say that the answer came. */
  const ask = () => {
    const question = Symbol("question");
    owing = question;
    return () => {
      if (owing === question) owing = undefined;
    };
  };
  return async ({ signal, alive }) => {
    if (page.isDestroyed()) return;
    if (owing) {
      // It hangs, and would keep the next page from loading.
      const over = new AbortController();
      const gone = () => over.abort();
      page.once("render-process-gone", gone);
      page.forcefullyCrashRenderer();
      await sleep(Infinity, AbortSignal.any([signal, over.signal]));
      page.off("render-process-gone", gone);
      if (signal.aborted || page.isDestroyed()) return;
    }
    const { promise: crashed, reject } = Promise.withResolvers<never>();
    const crash = (_event: unknown, { reason }: { reason: string }) => {
      owing = undefined;
      reject(new Failure("broken", `the page ended: ${reason}`));
    };
    const keep = async () => {
      // A page that cannot be loaded does not hang.
      await load().finally(ask());
      alive();
      while (!signal.aborted && !page.isDestroyed()) {
        if (page.isDevToolsOpened()) {
          alive();
        } else {
          // An answer can get lost when the page navigates, so the next question does not wait for it.
          void page
            .executeJavaScript("0")
            .finally(ask())
            .then(alive, () => {});
        }
        await sleep(every, signal);
      }
    };
    page.on("render-process-gone", crash);
    try {
      await Promise.race([crashed, keep(), sleep(Infinity, signal)]);
    } catch (error) {
      if (!page.isDestroyed()) throw error;
    } finally {
      page.off("render-process-gone", crash);
    }
  };
}

/** A computer that is awake. Make one for the whole app, because it listens for as long as the app runs. Sleep closes its connections without a word, so work that holds one starts again afterwards. */
export function awake(power: PowerMonitor): Need {
  const listeners = new Set<() => void>();
  let asleep = false;
  const turn = (now: boolean) => () => {
    asleep = now;
    for (const listener of listeners) listener();
  };
  power.on("suspend", turn(true));
  power.on("resume", turn(false));
  return need(
    new Failure("unavailable", "the computer sleeps"),
    () => !asleep,
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  );
}

/** A network. Nobody tells the main process when one goes or comes back, so this looks for it while work needs it: every ten seconds, and every two while there is none. */
export function network(net: Net): Need {
  return need(
    NO_NETWORK,
    () => net.isOnline(),
    (listener) => {
      let online = net.isOnline();
      const look = () => {
        const before = online;
        online = net.isOnline();
        if (online !== before) listener();
        timer = setTimeout(look, online ? LOOK.online : LOOK.offline);
      };
      let timer = setTimeout(look, online ? LOOK.online : LOOK.offline);
      return () => clearTimeout(timer);
    },
  );
}
