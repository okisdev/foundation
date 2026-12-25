import { Failure } from "../failure.ts";

/** How far the clocks of the two sides may be apart, and how long a message may be on its way, in milliseconds. */
const TOLERANCE = 300_000;

/** A message signed with a key that both sides know (HMAC with SHA-256). */
export interface Signed {
  key: string | Uint8Array;
  /** When it was signed, in seconds since 1970, as the sender wrote it. */
  time: string;
  /** What stands before the body in the text that is signed. It has to hold the time, or anyone could write another one. */
  prefix: (time: string) => string;
  /** The body as it arrived. */
  body: Uint8Array;
}

/**
 * Checks a signed message. It fails as `refused` when it is not signed with this key, or not signed just now.
 *
 * A message that passes can still be a repeat, so do its work with {@link once}.
 *
 * ```ts
 * const time = headers.get("x-slack-request-timestamp") ?? "";
 * const signature = headers.get("x-slack-signature")?.replace("v0=", "") ?? "";
 * await verify({ key, time, prefix: (at) => `v0:${at}:`, body }, [signature]);
 * ```
 *
 * @param signatures In hexadecimal or Base64. A sender that changes its key sends one for each, and one of them has to be right.
 */
export async function verify(signed: Signed, signatures: readonly string[]): Promise<void> {
  const { time } = signed;
  if (!/^\d{1,12}$/.test(time)) throw refusal("it does not say when it was signed");
  if (Math.abs(Number(time) * 1000 - Date.now()) > TOLERANCE) throw refusal("it was not signed just now");
  const key = await keyOf(signed, "verify");
  const text = textOf(signed);
  let isRight = false;
  // The system compares them, in the same time wherever the first difference is.
  for (const signature of signatures) {
    const bytes = bytesOf(signature);
    if (bytes && (await crypto.subtle.verify("HMAC", key, bytes, text))) isRight = true;
  }
  if (!isRight) throw refusal("its signature is wrong");
}

/** The signature of a message, in hexadecimal, for one who sends it. */
export async function signatureOf(signed: Signed): Promise<string> {
  const signature = await crypto.subtle.sign("HMAC", await keyOf(signed, "sign"), textOf(signed));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function refusal(reason: string): Failure {
  return new Failure("refused", reason, { about: "denied" });
}

function keyOf({ key }: Signed, use: "sign" | "verify"): Promise<CryptoKey> {
  const bytes = typeof key === "string" ? new TextEncoder().encode(key) : new Uint8Array(key);
  if (bytes.byteLength === 0) throw new RangeError("the key is empty, so anyone could sign with it");
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [use]);
}

function textOf({ time, prefix, body }: Signed): Uint8Array<ArrayBuffer> {
  const before = prefix(time);
  if (!before.includes(time)) throw new RangeError("the time is not a part of what is signed");
  const start = new TextEncoder().encode(before);
  const text = new Uint8Array(start.byteLength + body.byteLength);
  text.set(start);
  text.set(body, start.byteLength);
  return text;
}

function bytesOf(signature: string): Uint8Array<ArrayBuffer> | undefined {
  if (/^[0-9a-f]{64}$/i.test(signature)) {
    return Uint8Array.from(signature.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
  }
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) return undefined;
  return Uint8Array.from(atob(signature), (letter) => letter.charCodeAt(0));
}
