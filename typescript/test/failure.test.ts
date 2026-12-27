import { expect, test } from "vitest";

import { parseFailure } from "../src/failure.ts";
import {
  codes,
  codeMeaning,
  Failure,
  type FailureDetails,
  type Handlers,
  type Kind,
  meaning,
  request,
} from "../src/index.ts";
import { cases, type ExpectedFailure, expectFailure, only, outcome } from "./standard.ts";

interface JsonCase {
  json: unknown;
  expect: unknown;
}

cases<JsonCase>("failure", "json", { case: ["json"] }, ({ json, expect: expected }) => {
  const read = parseFailure(json);
  expect(read === undefined ? null : JSON.parse(JSON.stringify(read))).toEqual(expected);
});

const told = codes({ folder_exists: { name: "text" }, too_many: { count: "number" }, signed_out: {} });
const kind = (failure: { kind: Kind }) => ({ kind: failure.kind });
const handlers: Handlers<typeof told, unknown> = {
  codes: {
    folder_exists: ({ name }) => ({ code: "folder_exists", with: { name } }),
    too_many: ({ count }) => ({ code: "too_many", with: { count } }),
    signed_out: () => ({ code: "signed_out" }),
  },
  denied: () => ({ about: "denied" }),
  busy: () => ({ about: "busy" }),
  timeout: kind,
  unavailable: kind,
  refused: kind,
  too_large: kind,
  broken: kind,
  cancelled: kind,
};

interface MeaningCase {
  failure: { kind: Kind } & FailureDetails;
  expect: unknown;
}

cases<MeaningCase>("failure", "meaning", { case: ["failure"] }, ({ failure, expect: expected }) => {
  const { kind: known, ...details } = failure;
  only(details, ["about", "code", "with"]);
  expect(meaning(new Failure(known, "", details), told, handlers)).toEqual(expected);
});

interface AnswerCase {
  status: number;
  body: unknown;
  expect: ExpectedFailure;
}

cases<AnswerCase>(
  "failure",
  "answer",
  { case: ["status", "body"] },
  async ({ status, body, expect: expected }) => {
    const options = { within: 1000, limit: 1000, fetch: async () => Response.json(body, { status }) };
    expectFailure((await outcome(request("http://service/", options))).error, expected);
  },
);

test("a code is made with the values it needs", () => {
  expect(told.folder_exists({ name: "music" })).toEqual({ code: "folder_exists", with: { name: "music" } });
  expect(told.signed_out()).toEqual({ code: "signed_out" });
  // @ts-expect-error `name` is missing
  told.folder_exists({});
  // @ts-expect-error `name` is a text
  told.folder_exists({ name: 1 });
  // @ts-expect-error nobody declared it
  expect(told.folder_gone).toBeUndefined();
});

test("finding the words needs everything that can be meant", () => {
  const { busy: _, ...withoutBusy } = handlers;
  // @ts-expect-error `busy` is missing
  meaning(new Failure("refused", ""), told, withoutBusy);
  const { signed_out: __, ...known } = handlers.codes;
  // @ts-expect-error `signed_out` is missing
  meaning(new Failure("refused", ""), told, { ...handlers, codes: known });
});

test("a code alone has words when the app knows it", () => {
  expect(codeMeaning({ code: "signed_out" }, told, handlers.codes)).toEqual({ code: "signed_out" });
  for (const code of ["folder_gone", "toString", "__proto__"]) {
    expect(codeMeaning({ code }, told, handlers.codes)).toBeUndefined();
  }
});

test("a failure keeps its code when a call names the peer", () => {
  const failure = new Failure("refused", "it is there", told.folder_exists({ name: "a" })).by("disk", 2);
  expect(failure).toMatchObject({ peer: "disk", code: "folder_exists", with: { name: "a" } });
});
