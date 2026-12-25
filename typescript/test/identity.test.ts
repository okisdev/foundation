import { type DpopKey, dpopProof, generateDpopKey } from "authical/dpop";
import { createLocalIssuer } from "authical/testing";
import { createTokenVerifier } from "authical/verify";
import { expect, vi } from "vitest";

import { accept, compare, Failure, type Identity, type Match } from "../src/index.ts";
import { program } from "../src/node/index.ts";
import { cases, expectFailure, outcome } from "./standard.ts";

interface MatchCase {
  remembered: Identity;
  seen: Identity;
  expect: Match;
}

cases<MatchCase>(
  "identity",
  "match",
  { case: ["remembered", "seen"] },
  ({ remembered, seen, expect: expected }) => {
    expect(compare(remembered, seen)).toBe(expected);
  },
);

interface ProgramCase {
  parent: Record<string, string>;
  grants: string[];
  prints: string;
  expect: { sees: boolean };
}

cases<ProgramCase>(
  "identity",
  "program",
  { case: ["parent", "grants", "prints"], expect: ["sees"] },
  async ({ parent, grants, prints, expect: expected }) => {
    for (const [name, value] of Object.entries(parent)) vi.stubEnv(name, value);
    const { value, error } = await outcome(
      program("printenv", [prints], { within: 10_000, limit: 1024, grants }),
    );
    vi.unstubAllEnvs();
    expect(value?.text()).toBe(expected.sees ? parent[prints] : undefined);
    expectFailure(error, expected.sees ? undefined : { kind: "refused" });
  },
);

interface TokenCase {
  signedBy: "provider" | "other";
  issuer: "provider" | "other";
  audience: "service" | "other";
  starts: number;
  lasts: number;
  boundTo?: string;
  proof?: string;
  sent?: number;
  proofFor?: "other";
  keys?: "away" | "missing" | "page";
  expect: "admitted" | "refused" | "unavailable";
}

const UNREADABLE = {
  away: () => new Response(null, { status: 503 }),
  missing: () => new Response(null, { status: 404 }),
  page: () => new Response("<h1>Welcome to the hotel</h1>"),
};

/** authical checks the tokens. */
cases<TokenCase>(
  "identity",
  "token",
  {
    case: [
      "signedBy",
      "issuer",
      "audience",
      "starts",
      "lasts",
      "boundTo",
      "proof",
      "proofFor",
      "sent",
      "keys",
    ],
  },
  async ({
    signedBy,
    issuer,
    audience,
    starts,
    lasts,
    boundTo,
    proof,
    proofFor,
    sent = 1,
    keys: state,
    ...given
  }) => {
    const service = "https://service.test";
    const provider = await createLocalIssuer();
    const signer = signedBy === "provider" ? provider : await createLocalIssuer();
    const keys = new Map<string, DpopKey>();
    for (const name of [boundTo, proof]) if (name) keys.set(name, await generateDpopKey());
    const token = await signer.mintAccessToken(
      {
        sub: "person",
        clientId: "app",
        nbf: Math.floor((Date.now() + starts) / 1000),
        ...(issuer === "other" ? { iss: "https://other.test/api/auth" } : {}),
        ...(boundTo ? { cnf: { jkt: keys.get(boundTo)!.jkt } } : {}),
      },
      { expiresIn: lasts / 1000, audience: audience === "service" ? service : "https://other.test" },
    );
    const headers = new Headers({ authorization: `${proof ? "DPoP" : "Bearer"} ${token}` });
    if (proof)
      headers.set(
        "dpop",
        await dpopProof(keys.get(proof)!, "GET", proofFor ? `${service}/other` : service, token),
      );
    const verifier = createTokenVerifier({
      issuer: provider.issuer,
      audience: service,
      fetch: state ? async () => UNREADABLE[state]() : provider.fetch,
    });
    let answer = "";
    for (let time = 0; time < sent; time++) {
      const check = () => verifier.verifyRequest(new Request(service, { headers }));
      const { error } = await outcome(accept("provider", check));
      answer = error ? Failure.from(error).kind : "admitted";
    }
    expect(answer).toBe(given.expect);
  },
);
