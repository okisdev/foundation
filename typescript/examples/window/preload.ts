import { bridge } from "@okisdev/foundation/electron/preload";
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("app", bridge(ipcRenderer));
