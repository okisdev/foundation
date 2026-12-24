/**
 * Runs the phone example in Expo Go on an iOS simulator, with the package as it ships, against a service that misbehaves on request.
 *
 * It uses the simulator that is running, or the one that `PHONE` names, and leaves it as it was.
 */
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { call, Failure, Latest, request, type Status, type View } from "@okisdev/foundation";
import { program } from "@okisdev/foundation/node";

const root = join(import.meta.dirname, "../..");
const home = join(root, "build/phone");
const EXPO_GO = "host.exp.Exponent";
const minutes = (count: number) => count * 60_000;
/** Ends what goes on beside the test. */
const over = new AbortController();

const run = async (command: string, args: string[], within: number, directory = root, variables = {}) => {
  const output = await program(command, args, {
    variables,
    within,
    limit: 10 * 1024 * 1024,
    directory,
    grants: ["DEVELOPER_DIR"],
  });
  return output.text();
};
const simctl = (...args: string[]) => run("xcrun", ["simctl", ...args], minutes(3));

const expo = () => manifest.dependencies.expo.match(/\d+/)[0] as string;

/** Each version of Expo has its own. */
async function hasExpoGo(udid: string): Promise<boolean> {
  try {
    const app = (await simctl("get_app_container", udid, EXPO_GO)).trim();
    const plist = join(app, "Info.plist");
    const version = await run("plutil", ["-extract", "CFBundleShortVersionString", "raw", plist], minutes(1));
    return version.startsWith(`${expo()}.`);
  } catch {
    return false;
  }
}

async function fetchExpoGo(): Promise<string> {
  const { signal } = over;
  const asked = { within: minutes(1), limit: 1024 * 1024, attempts: 3, signal };
  const versions = (await request("https://api.expo.dev/v2/versions/latest", asked)).json() as {
    data: { sdkVersions: Record<string, { iosClientUrl: string }> };
  };
  const { iosClientUrl } = versions.data.sdkVersions[`${expo()}.0.0`]!;
  const archive = await request(iosClientUrl, { ...asked, within: minutes(5), limit: 1024 ** 3 });
  const app = join(home, "ExpoGo.app");
  await mkdir(app);
  await writeFile(join(home, "ExpoGo.tar.gz"), archive.body);
  await run("tar", ["-xzf", "../ExpoGo.tar.gz"], minutes(1), app);
  console.log("Expo Go is fetched");
  return app;
}

async function until(what: string, within: number, holds: () => boolean): Promise<void> {
  await call(what, { within, attempts: 10_000 }, async () => {
    if (!holds()) throw new Failure("unavailable", "not yet");
  });
  console.log(what);
}

function expect(what: string, actual: unknown, expected: unknown): void {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`${what} is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
  }
  console.log(what);
}

interface Outcome {
  kind: string;
  reason: string;
  took: number;
}

interface Report {
  error?: string;
  failures: Record<string, Outcome>;
  echo: number[];
  stored: number;
  aside: string;
  worker: { runs: number; status: Status };
}

function checkReport({ error, failures, echo, stored, aside, worker }: Report): void {
  expect("nothing went wrong on the way", error, undefined);
  const kinds = Object.entries(failures).map(([name, { kind }]) => [name, kind]);
  expect("each call fails as what it is", Object.fromEntries(kinds), {
    silent: "timeout",
    dripping: "timeout",
    endless: "too_large",
    refused: "refused",
    nobody: "unavailable",
  });
  const late = Object.values(failures).filter(({ took }) => took > 1500);
  expect("and by its deadline", late, []);
  expect("a refusal keeps its words", failures["refused"]!.reason.includes("not yours"), true);
  expect("bytes arrive as they were sent", echo, [0, 1, 254, 255]);
  expect("a value is stored", stored, 7);
  expect("text that is torn is kept aside", aside, '{"version":1,"da');
  expect("work that hangs is started again", worker, { runs: 2, status: { state: "done" } });
}

/** The service the app follows, with a few places that never behave. */
const folders = new Latest<View<string[]>>({ state: "ready", value: ["music"] });
const seen: string[] = [];
const waiting = new Set<ServerResponse>();
let report: Report | undefined;

const server = createServer(async (incoming, response) => {
  const { pathname, searchParams } = new URL(incoming.url!, "http://phone");
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  if (pathname === "/folders" && incoming.method === "GET") {
    const number = searchParams.get("seen");
    seen.push(number ?? "nothing");
    waiting.add(response);
    const left = new AbortController();
    response.on("close", () => {
      waiting.delete(response);
      left.abort();
    });
    const within = 10_000;
    const next = await folders.after(number === null ? undefined : Number(number), {
      within,
      signal: left.signal,
    });
    response.end(JSON.stringify(next));
  } else if (pathname === "/folders") {
    const before = "value" in folders.value ? folders.value.value : [];
    folders.set({ state: "ready", value: [...before, String(JSON.parse(body.toString()))] });
    response.end();
  } else if (pathname === "/echo") {
    response.end(body);
  } else if (pathname === "/refused") {
    response.writeHead(403).end("not yours");
  } else if (pathname === "/dripping" || pathname === "/endless") {
    while (!response.destroyed) {
      response.write("x".repeat(pathname === "/dripping" ? 1 : 10_000));
      await delay(50);
    }
  } else if (pathname === "/report") {
    report = JSON.parse(body.toString());
    response.end();
  }
});
const listen = async (one: Server) => {
  await new Promise<void>((resolve) => void one.listen(0, "127.0.0.1", resolve));
  return (one.address() as AddressInfo).port;
};
const service = `http://127.0.0.1:${await listen(server)}`;

await rm(home, { recursive: true, force: true });
await mkdir(home, { recursive: true });
await cp(join(root, "examples/phone"), home, { recursive: true });
const manifest = JSON.parse(await readFile(join(home, "package.json"), "utf8"));

interface Phone {
  udid: string;
  name: string;
  state: string;
  /** Xcode has called it both, and leaves it out for a simulator that nobody used yet. */
  lastUsedAt?: string;
  lastBootedAt?: string;
}
const { devices } = JSON.parse(await simctl("list", "devices", "available", "--json")) as {
  devices: Record<string, Phone[]>;
};
const phones = Object.entries(devices).flatMap(([system, list]) => (system.includes("iOS") ? list : []));
const wanted = process.env["PHONE"];
const phone = wanted
  ? phones.find(({ name, udid }) => name === wanted || udid === wanted)
  : (phones.find(({ state }) => state === "Booted") ?? phones.find(({ name }) => name.startsWith("iPhone")));
if (!phone) throw new Error("there is no iOS simulator");
const wasOff = phone.state !== "Booted";
const { udid } = phone;

async function preparePhone({ name, lastUsedAt, lastBootedAt }: Phone): Promise<void> {
  const fetching = lastUsedAt || lastBootedAt ? undefined : fetchExpoGo();
  // Its failure counts once the simulator runs, because one that still starts cannot be shut down.
  fetching?.catch(() => {});
  if (wasOff) await simctl("bootstatus", udid, "-b");
  console.log("the simulator runs");
  if (!(await hasExpoGo(udid))) await simctl("install", udid, await (fetching ?? fetchExpoGo()));
  // Otherwise the system asks a person whether the link may open the app, and nobody is there.
  const approval = "com.apple.launchservices.schemeapproval";
  const link = "com.apple.CoreSimulator.CoreSimulatorBridge-->exp";
  await simctl("spawn", udid, "defaults", "write", approval, link, EXPO_GO);
  console.log(`${name} is ready`);
}

const free = createServer();
const port = await listen(free);
await new Promise((resolve) => free.close(resolve));
let bundler: Promise<unknown> | undefined;

async function prepareApp(): Promise<void> {
  await cp(join(import.meta.dirname, "Drive.tsx"), join(home, "Drive.tsx"));
  const index = await readFile(join(home, "index.ts"), "utf8");
  await writeFile(join(home, "index.ts"), index.replaceAll("App", "Drive"));
  const packed = await run(
    "pnpm",
    ["pack", "--config.ignore-scripts=true", "--pack-destination", home],
    minutes(1),
  );
  manifest.dependencies["@okisdev/foundation"] = `file:${packed.trim().split("\n").at(-1)}`;
  await writeFile(join(home, "package.json"), JSON.stringify(manifest, null, 2));
  await run("pnpm", ["install", "--ignore-workspace"], minutes(5), home);
  bundler = program("pnpm", ["exec", "expo", "start", "--go", "--localhost", "--port", String(port)], {
    within: minutes(15),
    limit: 10 * 1024 * 1024,
    signal: over.signal,
    directory: home,
    variables: { CI: "1", EXPO_NO_TELEMETRY: "1", EXPO_PUBLIC_SERVICE: service },
  }).catch((error: unknown) => {
    if (!over.signal.aborted) console.error(error);
  });
  const lint = [
    join(root, "node_modules/oxlint/bin/oxlint"),
    "--type-aware",
    "--deny-warnings",
    "--no-ignore",
  ];
  await Promise.all([
    run("pnpm", ["types"], minutes(2), home),
    run("node", [...lint, "App.tsx", "index.ts"], minutes(1), home, {
      OXLINT_TSGOLINT_PATH: join(root, "node_modules/.bin/tsgolint"),
    }),
    bundle(),
  ]);
  console.log("the example compiles and passes its lint with the package as it ships");
}

/** Asks for what the phone will ask for first, so that it does not wait for it. */
async function bundle(): Promise<void> {
  const at = `http://127.0.0.1:${port}`;
  const { signal } = over;
  await request(`${at}/status`, { within: minutes(3), limit: 1000, attempts: 1000, signal });
  const asked = { within: minutes(3), limit: 100 * 1024 * 1024, signal };
  const headers = { accept: "application/expo+json", "expo-platform": "ios" };
  const { launchAsset } = (await request(at, { ...asked, headers })).json() as {
    launchAsset: { url: string };
  };
  await request(launchAsset.url, asked);
}

const preparing = [preparePhone(phone), prepareApp()];
try {
  await Promise.all(preparing);
  // An app that is still open from before would go on with the service it knows.
  await simctl("terminate", udid, EXPO_GO).catch(() => {});
  await simctl("openurl", udid, `exp://127.0.0.1:${port}`);
  await until("the app asks for the folders", minutes(2), () => seen.length > 0);
  await until("the phone has tried everything", minutes(2), () => report !== undefined);
  checkReport(report!);

  await until("it follows the folders", minutes(1), () => waiting.size === 1);
  await simctl("launch", udid, "com.apple.Preferences");
  await until("in the background it hangs up", minutes(1), () => waiting.size === 0);
  const asked = seen.length;
  folders.set({ state: "ready", value: ["music", "photos"] });
  await delay(3000);
  expect("and does not ask again", seen.length, asked);
  await simctl("launch", udid, EXPO_GO);
  const { number } = await folders.after(undefined, { within: 0 });
  await until("in front of a person it shows what is new", minutes(1), () => seen.at(-1) === String(number));
  console.log("phone: ok");
} finally {
  over.abort();
  // What is still being prepared would otherwise start the simulator again.
  await Promise.allSettled([...preparing, bundler]);
  await simctl("terminate", udid, EXPO_GO).catch(() => {});
  server.closeAllConnections();
  server.close();
  if (wasOff) await simctl("shutdown", udid);
}
