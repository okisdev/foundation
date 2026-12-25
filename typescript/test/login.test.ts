import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeviceCredentials, DeviceLoginConfig } from "authical/device";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { Failure, type Slot } from "../src/index.ts";
import { openLogin } from "../src/login.ts";
import { fileSlot } from "../src/node/index.ts";
import {
  cases,
  type ExpectedFailure,
  expectFailure,
  expectTook,
  only,
  onVirtualClock,
  outcome,
} from "./standard.ts";

beforeEach(() => {
  vi.useFakeTimers();
  // The timers behind this signal belong to the platform, and the virtual clock does not move them.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((time) => {
    const end = new AbortController();
    setTimeout(() => end.abort(new DOMException("no answer in time", "TimeoutError")), time);
    return end.signal;
  });
});
afterEach(() => void vi.useRealTimers());

interface Named {
  name: string;
  lasts: number;
}

interface Step {
  after?: number;
  grants?: Named;
  over?: boolean;
  refuses?: boolean;
  away?: boolean;
  page?: boolean;
  hang?: boolean;
}

interface Action {
  at: number;
  leaves?: number;
  ask?: boolean;
  insteadOf?: string;
  signIn?: Named;
  signOut?: boolean;
  look?: boolean;
  elsewhere?: Named;
}

interface Answer {
  login?: string | null;
  failure?: ExpectedFailure;
  left?: boolean;
  took?: [number, number];
}

interface KeepCase {
  stored: Named | null;
  early: number;
  within: number;
  provider: Step[];
  endFails?: boolean;
  saveFails?: number;
  do: Action[];
  expect: { answers: Answer[]; stored: string | null; spent: string[]; ended: string[] };
}

const credentials = ({ name, lasts }: Named): DeviceCredentials => ({
  user: { id: "person", email: "", name: "Person", image: null },
  tokens: {
    accessToken: `access-${name}`,
    refreshToken: name,
    idToken: null,
    accessTokenExpiresAt: Date.now() + lasts,
  },
});

const wait = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

/** A provider that does what a case says, at the other end of real requests. */
function provider({ provider: steps, endFails }: KeepCase) {
  const spent: string[] = [];
  const ended: string[] = [];
  let over: string | undefined;
  const answer = async (url: string, init: RequestInit): Promise<Response> => {
    const body = new URLSearchParams(init.body as URLSearchParams);
    if (url.endsWith("/revoke")) {
      if (endFails) return new Response(null, { status: 503 });
      ended.push(body.get("token")!);
      return new Response(null);
    }
    const token = body.get("refresh_token")!;
    const refusal = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    // The client asks a second time before it believes that a login is over.
    if (token === over) return refusal();
    const step = steps[spent.length] ?? steps.at(-1)!;
    only(step, ["after", "grants", "over", "refuses", "away", "page", "hang"]);
    spent.push(token);
    if (step.after) await wait(step.after);
    if (step.hang) {
      return new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }
    if (step.away) throw new TypeError("fetch failed");
    if (step.page) return new Response("<h1>Welcome to the hotel</h1>", { status: 403 });
    if (step.refuses) return Response.json({ error: "invalid_target" }, { status: 400 });
    if (step.over) {
      over = token;
      return refusal();
    }
    const { name, lasts } = step.grants!;
    return Response.json({
      access_token: `access-${name}`,
      refresh_token: name,
      expires_in: lasts / 1000,
    });
  };
  return { spent, ended, fetch: answer as NonNullable<DeviceLoginConfig["fetch"]> };
}

interface Shared extends Slot {
  /** What another process does. */
  elsewhere(text: string): void;
}

function memorySlot(text: string | null, saveFails: number): Shared {
  let held = text;
  let failures = saveFails;
  return {
    name: "memory",
    elsewhere: (next) => void (held = next),
    read: async () => held,
    write: async (next) => {
      if (failures-- > 0) throw new Failure("unavailable", "the disk is full");
      held = next;
    },
    setAside: async () => {
      throw new Error("a case never stores anything else than a login");
    },
  };
}

const nameIn = (text: string | null): string | null =>
  text === null ? null : (JSON.parse(text).data?.tokens.refreshToken ?? null);

cases<KeepCase>(
  "login",
  "keep",
  {
    case: ["stored", "early", "within", "provider", "endFails", "saveFails", "do"],
    expect: ["answers", "stored", "spent", "ended"],
  },
  async (given) => {
    const { stored, early, within, saveFails = 0, do: actions, expect: expected } = given;
    const { spent, ended, fetch } = provider(given);
    const text = stored && JSON.stringify({ version: 1, data: credentials(stored) });
    const slot = memorySlot(text, saveFails);
    const device = { issuer: "https://provider.test", clientId: "app", fetch };
    const login = await openLogin(slot, { peer: "provider", device, within, early, lock: null });

    // Every login that somebody can have used so far.
    const known = stored ? [credentials(stored)] : [];

    const run = async (action: Action): Promise<Answer> => {
      only(action, ["at", "leaves", "ask", "insteadOf", "signIn", "signOut", "look", "elsewhere"]);
      if (action.look) return { login: nameIn(await slot.read()) };
      if (action.elsewhere) {
        slot.elsewhere(JSON.stringify({ version: 1, data: credentials(action.elsewhere) }));
        return {};
      }
      if (action.ask || action.insteadOf) {
        const used = known.find(({ tokens }) => tokens.refreshToken === action.insteadOf);
        const answer = await (action.ask ? login.current() : login.insteadOf(used!));
        if (answer) known.push(answer);
        return { login: answer?.tokens.refreshToken ?? null };
      }
      await (action.signIn ? login.signIn(credentials(action.signIn)) : login.signOut());
      return {};
    };
    const answers = actions.map(async (action) => {
      await wait(action.at);
      const doing = outcome(run(action));
      if (action.leaves === undefined) return doing;
      const gone = { value: { left: true }, error: undefined, took: action.leaves };
      return Promise.race([doing, wait(action.leaves).then(() => gone)]);
    });
    const came = await onVirtualClock(Promise.all(answers));
    // What nobody waits for any more ends too.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(came).toHaveLength(expected.answers.length);
    for (const [index, { failure, took, ...answer }] of expected.answers.entries()) {
      only(answer, ["login", "left"]);
      const { value, error, took: actual } = came[index]!;
      expectFailure(error, failure);
      if (!failure) expect(value).toEqual(answer);
      expectTook(actual, took);
    }
    expect(nameIn(await slot.read())).toBe(expected.stored);
    expect(spent).toEqual(expected.spent);
    expect(ended).toEqual(expected.ended);
  },
);

test("a login is in a file of its owner, and what is not a login is set aside", async () => {
  vi.useRealTimers();
  const folder = mkdtempSync(join(tmpdir(), "foundation-"));
  try {
    const path = join(folder, "login.json");
    const device = { issuer: "https://provider.test", clientId: "app" };
    const options = { peer: "provider", device, within: 10_000, early: 300_000, lock: null };
    const first = await openLogin(fileSlot(path), options);
    expect(first.setAside).toBeUndefined();
    await first.signIn(credentials({ name: "a", lasts: 600_000 }));
    const again = await openLogin(fileSlot(path), options);
    expect((await again.current())?.tokens.refreshToken).toBe("a");

    writeFileSync(path, '{"version":1,"data":{"user":{},"tokens":{}}}');
    expect(await again.current()).toBeNull();
    expect(readFileSync(again.setAside!, "utf8")).toContain('"tokens":{}');

    writeFileSync(path, '{"version":2,"data":{}}');
    const { error } = await outcome(again.current());
    expectFailure(error, { kind: "refused", reason: "version 2", peer: path });
    expect(readFileSync(path, "utf8")).toContain('"version":2');
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("processes that share a login take turns through its lock", async () => {
  const slot = memorySlot(JSON.stringify({ version: 1, data: credentials({ name: "a", lasts: 0 }) }), 0);
  const { spent, fetch } = provider({
    provider: [{ after: 1000, grants: { name: "b", lasts: 600_000 } }],
  } as KeepCase);
  const turns = new Map<string, Promise<unknown>>();
  const lock = async <R>(name: string, step: () => Promise<R>): Promise<R> => {
    const turn = (turns.get(name) ?? Promise.resolve()).then(step);
    turns.set(
      name,
      turn.catch(() => {}),
    );
    return turn;
  };
  const processes = [1, 2].map(() => {
    const device = { issuer: "https://provider.test", clientId: "app", fetch };
    return openLogin(slot, { peer: "provider", device, within: 10_000, early: 300_000, lock });
  });
  const [one, two] = await Promise.all(processes);
  const both = await onVirtualClock(Promise.all([one!.current(), two!.current()]));
  expect(both.map((login) => login?.tokens.refreshToken)).toEqual(["b", "b"]);
  expect(spent).toEqual(["a"]);
});

test("a sign-out waits for a refresh for as long as its requests may take", async () => {
  const text = JSON.stringify({ version: 1, data: credentials({ name: "a", lasts: 0 }) });
  const { ended, fetch } = provider({
    provider: [{ after: 55_000, grants: { name: "b", lasts: 600_000 } }],
  } as KeepCase);
  const device = { issuer: "https://provider.test", clientId: "app", fetch };
  const options = { peer: "provider", device, within: 60_000, early: 300_000, lock: null };
  const login = await openLogin(memorySlot(text, 0), options);
  const asked = login.current();
  await vi.advanceTimersByTimeAsync(1000);
  await onVirtualClock(Promise.all([asked, login.signOut()]));
  expect(ended).toEqual(["b"]);
});
