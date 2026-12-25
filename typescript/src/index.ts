/**
 * One type for each boundary of a program. None of them can be used without deciding how it fails.
 *
 * Everything here runs wherever JavaScript does. What belongs to one platform is in a part of its own: `/web`, `/node`, `/electron/main`, `/electron/preload`, `/electron/window`, and `/react-native`.
 *
 * @module
 */
export { type Attempt, type CallOptions, call, read } from "./call.ts";
export { Failure, type FailureDetails, type Kind } from "./failure.ts";
export { accept, compare, type Identity, type Match } from "./identity.ts";
export { type Answer, request, type RequestOptions } from "./request.ts";
export { type Need, need } from "./need.ts";
export { type Format, openStore, type Slot, type Store, type Texts, textSlot, type World } from "./state.ts";
export * as view from "./view.ts";
export { Latest, type Numbered, type View } from "./view.ts";
export { Queue, type Run, type Status, work, type Worker, type WorkOptions } from "./work.ts";
