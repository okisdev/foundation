import { beforeEach, expect, test, vi } from "vitest";

import { network, visible } from "../src/web/index.ts";

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
const browser = new EventTarget();
const navigator = { onLine: true };

beforeEach(() => {
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", navigator);
  vi.stubGlobal("addEventListener", browser.addEventListener.bind(browser));
  vi.stubGlobal("removeEventListener", browser.removeEventListener.bind(browser));
});

test("a page knows whether there is a network", () => {
  const need = network();
  const listener = vi.fn();
  const unsubscribe = need.subscribe(listener);
  expect(need.missing()).toBeUndefined();
  navigator.onLine = false;
  browser.dispatchEvent(new Event("offline"));
  expect(need.missing()).toMatchObject({ code: "no_network" });
  navigator.onLine = true;
  browser.dispatchEvent(new Event("online"));
  expect([need.missing(), listener.mock.calls.length]).toEqual([undefined, 2]);
  unsubscribe();
  browser.dispatchEvent(new Event("offline"));
  expect(listener).toHaveBeenCalledTimes(2);
});

test("a page knows whether someone can see it", () => {
  const need = visible();
  const listener = vi.fn();
  const unsubscribe = need.subscribe(listener);
  page.visibilityState = "hidden";
  page.dispatchEvent(new Event("visibilitychange"));
  expect([need.missing(), listener.mock.calls.length]).toEqual([
    expect.objectContaining({ code: "in_background" }),
    1,
  ]);
  unsubscribe();
  page.dispatchEvent(new Event("visibilitychange"));
  expect(listener).toHaveBeenCalledOnce();
});
