/**
 * What the preload script of a window hands to its page.
 *
 * @module
 */
import type { IpcRenderer } from "electron";

import type { CALL, CANCEL, Reply } from "./message.ts";

// Repeated and not imported, because a sandboxed preload script can load no other file, and a bundler that builds it together with the app would move what both import into one.
const call: typeof CALL = "foundation:call";
const cancel: typeof CANCEL = "foundation:cancel";

/** All that a page gets to reach the app. */
export interface Bridge {
  /** `until` is the deadline in milliseconds since 1970, because that clock is the same in every process. */
  call(id: string, name: string, input: unknown, until: number): Promise<Reply>;
  cancel(id: string): void;
}

/**
 * The two functions a page needs, without the rest of Electron.
 *
 * Bundle the preload script into one file. When it imports more than this, build it apart from the app.
 *
 * ```ts
 * contextBridge.exposeInMainWorld("app", bridge(ipcRenderer));
 * ```
 */
export function bridge(ipc: IpcRenderer): Bridge {
  return {
    call: (id, name, input, until) => ipc.invoke(call, id, name, input, until),
    cancel: (id) => ipc.send(cancel, id),
  };
}
