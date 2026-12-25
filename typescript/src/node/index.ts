/**
 * Files, child processes, and links to them.
 *
 * @module
 */
export { download, save, type SaveOptions } from "./download.ts";
export { fileSlot, replace } from "./file.ts";
export {
  follow,
  type FollowOptions,
  type Output,
  pipeWire,
  program,
  type ProgramOptions,
  stdioWire,
  talk,
  type TalkOptions,
} from "./program.ts";
