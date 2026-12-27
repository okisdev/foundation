/**
 * A small phone app with every boundary in it. It follows the folders of a service, and shows the last ones it knows while there is no way to ask.
 *
 * Run it with `EXPO_PUBLIC_SERVICE=http://<address> pnpm start`. The service answers `GET /folders?seen=<number>` with a numbered view, and adds the name that `POST /folders` sends.
 */
import {
  type Code,
  codeMeaning,
  codes,
  Failure,
  type FailureData,
  type Handlers,
  Latest,
  meaning,
  type Numbered,
  openStore,
  request,
  type Status,
  textSlot,
  type View,
  view,
  work,
} from "@okisdev/foundation";
import { foreground, network } from "@okisdev/foundation/react-native";
import * as Network from "expo-network";
import Storage from "expo-sqlite/kv-store";
import { useEffect, useState } from "react";
import { AppState, Button, StyleSheet, Text, TextInput, View as Box } from "react-native";

const SERVICE = process.env.EXPO_PUBLIC_SERVICE ?? "http://localhost:8080";
const LIMIT = 64 * 1024;

/** What comes from the network or an older version of the app is checked before it is believed. */
function foldersOf(data: unknown): string[] {
  if (Array.isArray(data) && data.every((name) => typeof name === "string")) return data;
  throw new TypeError("it is not a list of folders");
}

/** What this app and its service tell a person. The app has the words, in the language of the phone. */
const told = codes({ folders_off: {}, folder_exists: { name: "text" }, no_network: {}, in_background: {} });
const english: Handlers<typeof told, string> = {
  codes: {
    folders_off: () => "The folders are turned off.",
    folder_exists: ({ name }) => `${name} is there already.`,
    no_network: () => "There is no network.",
    in_background: () => "It goes on when you come back.",
  },
  denied: () => "Sign in to see the folders.",
  busy: () => "That was too often. Wait a moment.",
  timeout: () => "It took too long. Try again.",
  unavailable: () => "The folders cannot be reached.",
  refused: () => "That is not possible.",
  too_large: () => "That is too much at once.",
  broken: () => "Something is wrong. We have to repair it.",
  cancelled: () => "It was cancelled.",
};
const words = (failure: FailureData) => meaning(failure, told, english);
const codeWords = (code: Code) => codeMeaning(code, told, english.codes) ?? code.code;
const asking = new Failure("unavailable", "it was not asked yet").toJSON();

interface Known {
  folders: string[] | null;
}

const FORMAT = {
  version: 1,
  initial: { folders: null } as Known,
  parse: (data: unknown): Known => {
    const { folders } = data as Known;
    return { folders: folders === null ? null : foldersOf(folders) };
  },
};

const needs = [foreground(AppState), network(Network)];

async function ask(seen: number | undefined, signal: AbortSignal): Promise<Numbered<View<string[]>>> {
  const url = `${SERVICE}/folders${seen === undefined ? "" : `?seen=${seen}`}`;
  const answer = await request(url, { within: 20_000, limit: LIMIT, signal });
  return Latest.parse(answer.json(), (data) => view.parse(data, foldersOf));
}

export function App() {
  const [shown, setShown] = useState<View<string[]>>(() => ({
    state: "loading",
    until: Date.now() + 20_000,
  }));
  const [name, setName] = useState("");
  const [saved, setSaved] = useState("");

  useEffect(() => {
    const tell = (status: Status) => {
      if ("failure" in status) setShown((now) => view.settle(now, status));
    };
    // The folders of last time need no network, so they are there first.
    const known = openStore(textSlot(Storage, "known"), FORMAT);
    const remember = known.then(({ value: { folders } }) => {
      if (folders === null) return;
      setShown((now) => {
        if ("value" in now) return now;
        return { state: "stale", value: folders, failure: "failure" in now ? now.failure : asking };
      });
    });
    const following = work(
      "folders",
      { quiet: 30_000, restarts: Infinity, needs },
      async ({ signal, alive }) => {
        await remember;
        let seen: number | undefined;
        while (!signal.aborted) {
          const next = await ask(seen, signal);
          alive();
          seen = next.number;
          setShown(next.value);
          if (next.value.state === "ready") await (await known).set({ folders: next.value.value });
        }
      },
    );
    tell(following.status);
    const unsubscribe = following.subscribe(tell);
    return () => {
      unsubscribe();
      void following.stop(1000);
    };
  }, []);

  useEffect(() => {
    if (shown.state !== "loading") return undefined;
    const end = () => setShown((now) => view.at(now, Date.now()));
    const timer = setTimeout(end, Math.max(0, shown.until - Date.now()));
    return () => clearTimeout(timer);
  }, [shown]);

  const add = async () => {
    setSaved("Saving");
    try {
      const body = JSON.stringify(name);
      await request(`${SERVICE}/folders`, { method: "POST", body, within: 5000, limit: LIMIT });
      setSaved(`Saved ${name}`);
      setName("");
    } catch (error) {
      setSaved(words(Failure.from(error)));
    }
  };

  return (
    <Box style={styles.page}>
      <Text testID="folders">
        {view.match(shown, {
          off: codeWords,
          loading: () => "Loading",
          ready: ({ value }) => value.join(", "),
          stale: ({ value, failure }) => `${value.join(", ")} (${words(failure)})`,
          failed: ({ failure }) => words(failure),
        })}
      </Text>
      <TextInput accessibilityLabel="New folder" value={name} onChangeText={setName} style={styles.input} />
      <Button title="Add" onPress={add} disabled={name === ""} />
      <Text testID="saved">{saved}</Text>
    </Box>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, justifyContent: "center", gap: 12, padding: 24 },
  input: { borderWidth: StyleSheet.hairlineWidth, padding: 12 },
});
