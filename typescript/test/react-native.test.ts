import { EventEmitter } from "node:events";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { work } from "../src/index.ts";
import { foreground, network } from "../src/react-native/index.ts";
import { onVirtualClock } from "./standard.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const pause = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

class Phone extends EventEmitter {
  currentState = "active";
  first = Promise.resolve({ isConnected: true });
  addEventListener = (_: string, listener: () => void) => this.#listen("app", listener);
  addNetworkStateListener = (listener: (state: { isConnected?: boolean }) => void) =>
    this.#listen("network", listener);
  getNetworkStateAsync = () => this.first;
  turn = (state: string) => {
    this.currentState = state;
    this.emit("app", state);
  };
  #listen(name: string, listener: (state: never) => void) {
    const hear = (state: unknown) => listener(state as never);
    this.on(name, hear);
    return { remove: () => void this.off(name, hear) };
  }
}

const loop = async ({ signal, alive }: { signal: AbortSignal; alive: () => void }) => {
  for (; !signal.aborted; alive()) await pause(100);
};

test("work ends in the background and starts again in front of a person", async () => {
  const phone = new Phone();
  const worker = work("test", { quiet: 1000, needs: [foreground(phone)] }, loop);
  phone.turn("inactive");
  await vi.advanceTimersByTimeAsync(500);
  expect(worker.status).toEqual({ state: "running", restarts: 0 });
  phone.turn("background");
  await vi.advanceTimersByTimeAsync(500);
  expect(worker.status).toMatchObject({ state: "resting", failure: { code: "in_background" } });
  phone.turn("active");
  await vi.advanceTimersByTimeAsync(500);
  expect(worker.status).toEqual({ state: "running", restarts: 0 });
  await onVirtualClock(worker.stop(1000));
  expect(phone.listenerCount("app")).toBe(0);
});

test("work rests without a network and is there again with it", async () => {
  const phone = new Phone();
  const worker = work("test", { quiet: 1000, needs: [network(phone)] }, loop);
  await vi.advanceTimersByTimeAsync(500);
  expect(worker.status).toEqual({ state: "running", restarts: 0 });
  phone.emit("network", { isConnected: false });
  await vi.advanceTimersByTimeAsync(500);
  expect(worker.status).toMatchObject({ state: "resting", failure: { code: "no_network" } });
  phone.emit("network", { isConnected: true });
  await vi.advanceTimersByTimeAsync(500);
  expect(worker.status).toEqual({ state: "running", restarts: 0 });
  void worker.stop(1000);
});

test("the first answer about the network does not undo a newer event", async () => {
  const phone = new Phone();
  phone.first = pause(100).then(() => ({ isConnected: true }));
  const need = network(phone);
  phone.emit("network", { isConnected: false });
  await vi.advanceTimersByTimeAsync(200);
  expect(need.missing()).toMatchObject({ code: "no_network" });
});

test("a phone that starts without a network says so", async () => {
  const phone = new Phone();
  phone.first = Promise.resolve({ isConnected: false });
  const need = network(phone);
  const listener = vi.fn();
  need.subscribe(listener);
  expect(need.missing()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect([need.missing(), listener.mock.calls.length]).toEqual([
    expect.objectContaining({ code: "no_network" }),
    1,
  ]);
});
