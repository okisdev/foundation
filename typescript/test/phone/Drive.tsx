/** Runs beside the example on a phone, tries what only a phone can answer, and reports it to `run.ts`. */
import { type Failure, openStore, request, textSlot, work } from "@okisdev/foundation";
import Storage from "expo-sqlite/kv-store";
import { useEffect } from "react";

import { App } from "./App";

const SERVICE = process.env.EXPO_PUBLIC_SERVICE!;
const options = { within: 1000, limit: 1000 };
/** For what has to succeed, also on a phone that has only just started on a busy machine. */
const patient = { ...options, within: 30_000 };

const failureOf = async (running: Promise<unknown>) => {
  const started = performance.now();
  const { kind, reason } = await running.then(
    () => ({ kind: "none", reason: "it answered" }),
    (error: Failure) => error,
  );
  return { kind, reason, took: Math.round(performance.now() - started) };
};

async function probe() {
  const format = { version: 1, initial: 0, parse: Number };
  await Storage.removeItem("probe");
  await (await openStore(textSlot(Storage, "probe"), format)).set(7);
  await Storage.setItem("torn", '{"version":1,"da');
  const torn = await openStore(textSlot(Storage, "torn"), format);

  let runs = 0;
  const worker = work("probe", { quiet: 300 }, async ({ signal }) => {
    if (++runs > 1) return;
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
  });
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const bytes = new Uint8Array([0, 1, 254, 255]);
  const echo = await request(`${SERVICE}/echo`, { ...patient, method: "POST", body: bytes });
  return {
    failures: {
      silent: await failureOf(request(`${SERVICE}/silent`, options)),
      dripping: await failureOf(request(`${SERVICE}/dripping`, options)),
      endless: await failureOf(request(`${SERVICE}/endless`, patient)),
      refused: await failureOf(request(`${SERVICE}/refused`, patient)),
      nobody: await failureOf(request("http://127.0.0.1:9/", patient)),
    },
    echo: [...echo.body],
    stored: (await openStore(textSlot(Storage, "probe"), format)).value,
    aside: torn.setAside !== undefined && (await Storage.getItem(torn.setAside)),
    worker: { runs, status: worker.status },
  };
}

export function Drive() {
  useEffect(() => {
    void probe()
      .catch((error: unknown) => ({ error: String(error) }))
      .then((result) =>
        request(`${SERVICE}/report`, { ...patient, method: "POST", body: JSON.stringify(result) }),
      );
  }, []);
  return <App />;
}
