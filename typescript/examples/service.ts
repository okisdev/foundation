/**
 * A small service with every boundary in it but a login, because nobody signs in to it. It keeps a list of folders in existence.
 *
 * What is wanted is stored first, supervised work makes it true, and a client asks over HTTP what a person would see.
 * Run it with `node examples/service.ts` after `pnpm build`.
 */
import { mkdir, mkdtemp, readdir, rm, rmdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  call,
  codes,
  Failure,
  type FailureData,
  log,
  meaning,
  openStore,
  request,
  type View,
  view,
  work,
  type World,
} from "@okisdev/foundation";
import { fileLog, fileSlot } from "@okisdev/foundation/node";
import { told } from "@okisdev/foundation/service";

/** What the service tells people. Its clients know the same codes, and have the words in each language. */
const known = codes({ in_the_way: { name: "text" } });

function words(failure: FailureData): string {
  const text = meaning(failure, known, {
    codes: { in_the_way: ({ name }) => `Something else is called ${name}. Move it away.` },
    denied: () => "Sign in to see the folders.",
    busy: () => "That was too often. Wait a moment.",
    timeout: () => "It took too long. Try again.",
    unavailable: () => "The service cannot be reached.",
    refused: () => "The service cannot do that.",
    too_large: () => "That is too much at once.",
    broken: () => "Something is wrong with the service.",
    cancelled: () => "It was cancelled.",
  });
  return failure.id === undefined ? text : `${text} If it happens again, tell us this number: ${failure.id}`;
}

interface Wanted {
  folders: string[];
}

const FORMAT = {
  version: 1,
  initial: { folders: [] } as Wanted,
  parse: (data: unknown) => {
    const { folders } = data as Wanted;
    if (!Array.isArray(folders)) throw new TypeError("folders is not a list");
    return { folders: folders.map(String) };
  },
};

const root = await mkdtemp(join(tmpdir(), "foundation-"));
const home = join(root, "folders");
const slot = fileSlot(join(root, "wanted.json"));
const kept = fileLog(join(root, "service.log"), { size: 1024 * 1024 });
log.to(kept);
log.info("service", "it starts", { private: { root } });

const folders: World<true> = {
  list: async () => {
    await mkdir(home, { recursive: true });
    // Something else under a wanted name stays missing, so that creating the folder says what is in its way.
    const entries = await readdir(home, { withFileTypes: true });
    return new Map(entries.filter((one) => one.isDirectory()).map(({ name }) => [name, true as const]));
  },
  apply: async (name) => {
    try {
      await mkdir(join(home, name));
    } catch (error) {
      const { kind, reason } = Failure.from(error);
      throw new Failure(kind, reason, known.in_the_way({ name }));
    }
  },
  remove: (name) => rmdir(join(home, name)),
};

await (await openStore(slot, FORMAT)).set({ folders: ["music", "photos"] });

let shown: View<string[]> = { state: "loading", until: Date.now() + 5000 };

/** Makes the stored wish true, again and again, and says what came of it. */
const keeper = work("folders", { quiet: 5000 }, async ({ signal, alive }) => {
  while (!signal.aborted) {
    alive();
    try {
      const store = await openStore(slot, FORMAT);
      const names = (wanted: Wanted) => new Map(wanted.folders.map((name) => [name, true as const]));
      const [failure] = (await store.reconcile(names, folders)).values();
      if (failure) throw failure;
      shown = view.settle(shown, { value: store.value.folders });
    } catch (error) {
      // This view leaves the service, so nothing goes with it that is not for others.
      shown = view.settle(shown, { failure: told(error) });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

const server = createServer({ requestTimeout: 5000 }, (_, response) => {
  shown = view.at(shown, Date.now());
  response.setHeader("content-type", "application/json").end(JSON.stringify(shown));
});
await new Promise<void>((resolve) => void server.listen(0, "127.0.0.1", resolve));

try {
  const { port } = server.address() as AddressInfo;
  const answer = await call("service", { within: 5000, attempts: 10 }, async ({ signal }) => {
    const response = await request(`http://127.0.0.1:${port}/`, { within: 2000, limit: 64 * 1024, signal });
    const seen = response.json() as View<string[]>;
    if (seen.state === "loading") throw new Failure("unavailable", "it is still loading");
    return seen;
  });

  console.log(
    view.match(answer, {
      off: ({ code }) => `off: ${code}`,
      loading: () => "loading",
      ready: ({ value }) => `ready: ${value.join(", ")}`,
      stale: ({ value, failure }) => `${value.join(", ")} (old: ${words(failure)})`,
      failed: ({ failure }) => `failed: ${words(failure)}`,
    }),
  );
  if (answer.state !== "ready") process.exitCode = 1;
} finally {
  await keeper.stop(1000);
  server.close();
  await log.flush(1000);
  await rm(root, { recursive: true });
}
