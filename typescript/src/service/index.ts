/**
 * What a service decides about those who ask it: how much they may send, how often, whether they are who they say, and what they hear.
 *
 * It needs the `crypto` that browsers, Node, and Workers have, and nothing of one platform.
 *
 * @module
 */
export { receive, receiveJson, type ReceiveOptions } from "./receive.ts";
export { acceptedLanguages } from "./languages.ts";
export { type Reply, replyOf, responseOf, told } from "./reply.ts";
export { memoryNotes, type Note, type Notes, once, type OnceOptions } from "./once.ts";
export { signatureOf, type Signed, verify } from "./signature.ts";
export { type Counts, memoryCounts, Tries, type TriesOptions } from "./tries.ts";
