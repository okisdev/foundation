/**
 * One type for each boundary of a program. None of them can be used without deciding how it fails.
 *
 * Everything here runs wherever JavaScript does. What belongs to one platform is in a part of its own: `/service`, `/web`, `/node`, `/electron/main`, `/electron/preload`, `/electron/window`, and `/react-native`.
 *
 * @module
 */
export { type Attempt, type CallOptions, call, Pace, read } from "./call.ts";
export {
  deliver,
  type DeliverOptions,
  type Item,
  item,
  type Outbox,
  type OutboxOptions,
  type Outgoing,
  openOutbox,
  type PeriodOptions,
  periods,
  type Try,
} from "./delivery.ts";
export {
  type About,
  type Code,
  Failure,
  type FailureData,
  type FailureDetails,
  type Kind,
  type Values,
} from "./failure.ts";
export { accept, compare, type Identity, type Match } from "./identity.ts";
export { type LanguageOptions, pickLanguage } from "./language.ts";
export {
  type Link,
  type LinkOptions,
  openLink,
  type SocketLike,
  socketWire,
  streamWire,
  type Wire,
} from "./link.ts";
export { lines, type LinesOptions } from "./lines.ts";
export { type Answer, request, requestLines, type RequestOptions, type SendOptions } from "./request.ts";
export { type CodeHandlers, codeMeaning, type Codes, codes, type Handlers, meaning } from "./code.ts";
export { type Level, log, type LogPlace, type LogRecord, type RecordDetails, shared } from "./log.ts";
export { type Need, need } from "./need.ts";
export {
  bringForward,
  type Format,
  openStore,
  type Slot,
  type Store,
  type Texts,
  textSlot,
  type Versions,
  type World,
} from "./state.ts";
export * as view from "./view.ts";
export { Latest, type Numbered, type View } from "./view.ts";
export { Queue, type Run, type Status, work, type Worker, type WorkOptions } from "./work.ts";
