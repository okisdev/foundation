/**
 * What work in a phone app can need.
 *
 * Texts are stored with `textSlot` and `expo-sqlite/kv-store` or `AsyncStorage`, and `request` uses the global `fetch` of Expo.
 *
 * @module
 */
import { inBackground, type Need, need, NO_NETWORK } from "../need.ts";

interface Subscription {
  remove(): void;
}

/** `AppState` of `react-native`. */
export interface AppStates {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: () => void): Subscription;
}

/**
 * An app that a person has open. In the background the system freezes the app and closes its connections.
 *
 * The moments in which an app is only covered, by the app switcher or a call that rings, do not count.
 */
export function foreground(app: AppStates): Need {
  return need(
    inBackground("the app is in the background"),
    () => app.currentState !== "background",
    (listener) => {
      const subscription = app.addEventListener("change", listener);
      return () => subscription.remove();
    },
  );
}

interface NetworkState {
  isConnected?: boolean;
}

/** The module `expo-network`. */
export interface Networks {
  getNetworkStateAsync(): Promise<NetworkState>;
  addNetworkStateListener(listener: (state: NetworkState) => void): Subscription;
}

/** A network. Make one for the whole app, because it listens for as long as the app runs. Until the system says something else, there is one. */
export function network(networks: Networks): Need {
  const listeners = new Set<() => void>();
  let connected: boolean | undefined;
  const hear = ({ isConnected = true }: NetworkState) => {
    connected = isConnected;
    for (const listener of listeners) listener();
  };
  networks.addNetworkStateListener(hear);
  networks.getNetworkStateAsync().then(
    // An event that came first is newer than this answer.
    (state) => connected ?? hear(state),
    () => {},
  );
  return need(
    NO_NETWORK,
    () => connected !== false,
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  );
}
