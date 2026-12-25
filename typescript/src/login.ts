/**
 * The proof that a person has signed in, kept for as long as the provider agrees.
 *
 * It needs [authical](https://github.com/assistant-ui/authical), which talks to the provider. `authical/device` signs a person in, and `authical/verify` checks the token in a service.
 *
 * @module
 */
import {
  createDeviceLogin,
  type DeviceCredentials,
  type DeviceLogin,
  type DeviceLoginConfig,
} from "authical/device";
import { createLoginKeeper, type LoginKeeper } from "authical/keeper";

import { checkTime } from "./call.ts";
import { Failure, unreachable } from "./failure.ts";
import { type Format, openStore, type Slot, type Store } from "./state.ts";

/**
 * Runs `step` while nobody else who shares the login runs one of the same `name`, and throws when it gives up waiting.
 *
 * The two names are two locks: `write` is taken while `refresh` is held. It does not reach a sign-out in one process during a refresh in another, which ends the spent token too.
 */
export type LoginLock = <R>(name: "refresh" | "write", step: () => Promise<R>) => Promise<R>;

export interface LoginOptions {
  /** The provider, in words a person knows. Failures name it. */
  peer: string;
  /** Who the app is to the provider. */
  device: Omit<DeviceLoginConfig, "requestTimeoutMs" | "refreshBeforeExpiryMs">;
  /** How long one request to the provider may take, in milliseconds. */
  within: number;
  /** A login whose access token has less time left than this is refreshed before it is used, in milliseconds. */
  early: number;
  /** Makes every process that uses the slot take turns, or `null` when this is the only one. */
  lock: LoginLock | null;
}

/** Time for the slot, and for the pause between the two requests of a refresh. */
const TIME_TO_STORE = 30_000;

const FORMAT: Format<DeviceCredentials | null> = {
  version: 1,
  initial: null,
  parse: (data) => {
    if (data === null) return null;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the next lines check it
    const login = data as DeviceCredentials;
    const { accessToken, refreshToken, accessTokenExpiresAt } = login.tokens;
    const isWhole =
      typeof login.user.id === "string" &&
      typeof accessToken === "string" &&
      (refreshToken === null || typeof refreshToken === "string") &&
      typeof accessTokenExpiresAt === "number";
    if (!isWhole) throw new TypeError("it is not a login");
    return login;
  },
};

/**
 * Opens the place that holds a login. There is none in it until {@link Login.signIn}.
 *
 * ```ts
 * const device = { issuer: "https://accounts.example.com", clientId: "app" };
 * const options = { peer: "Example", device, within: 10_000, early: 300_000, lock: null };
 * const login = await openLogin(fileSlot("login.json"), options);
 * const authorization = await login.device.start();
 * await login.signIn(await login.device.wait(authorization));
 * const current = await login.current();
 * ```
 */
export async function openLogin(slot: Slot, options: LoginOptions): Promise<Login> {
  checkTime("within", options.within);
  checkTime("early", options.early);
  const { setAside } = await openStore(slot, FORMAT);
  return new Login(slot, options, setAside);
}

function hasTimeLeft({ tokens }: DeviceCredentials): boolean {
  return tokens.accessTokenExpiresAt > Date.now();
}

/** The one login of an app. */
export class Login {
  /** Signs a person in: `start` answers the code to show, and `wait` the login once the person has approved it. */
  readonly device: DeviceLogin;
  readonly #peer: string;
  readonly #keeper: LoginKeeper;
  readonly #open: () => Promise<Store<DeviceCredentials | null>>;
  /** An access token that a service refused, and why there is no other one yet. */
  #refused: { token: string; error: unknown } | undefined;
  #setAside: string | undefined;

  /** Use {@link openLogin}. */
  constructor(slot: Slot, { peer, device, within, early, lock }: LoginOptions, setAside: string | undefined) {
    this.#peer = peer;
    this.#setAside = setAside;
    this.device = createDeviceLogin({ ...device, requestTimeoutMs: within, refreshBeforeExpiryMs: early });
    // Opened for each step, because another process can have changed it.
    const open = async () => {
      const store = await openStore(slot, FORMAT);
      this.#setAside = store.setAside ?? this.#setAside;
      return store;
    };
    this.#open = open;
    const { device: provider } = this;
    this.#keeper = createLoginKeeper({
      login: {
        ...provider,
        isFresh: (login) => !this.#isRefused(login) && provider.isFresh(login),
        refresh: async (login) => {
          try {
            return await provider.refresh(login);
          } catch (error) {
            if (this.#isRefused(login)) this.#refused!.error = error;
            throw error;
          }
        },
      },
      // A sign-out that stops waiting for a refresh ends the wrong token, and a refresh is two requests at most.
      waitMs: 2 * within + TIME_TO_STORE,
      store: {
        read: async () => (await open()).value,
        write: async (login) => (await open()).set(login),
        remove: async () => (await open()).set(null),
        ...(lock ? { lock } : {}),
      },
    });
  }

  /** Where the old text is, when it could not be read as a login. It can still hold tokens. */
  get setAside(): string | undefined {
    return this.#setAside;
  }

  /**
   * The login with an access token that lasts, refreshed first when it is due, or `null` when nobody is signed in.
   *
   * An outage leaves the login in use until its access token ends, and is a {@link Failure} after that. Only the provider ends a login.
   */
  current(): Promise<DeviceCredentials | null> {
    return this.#try(() => this.#usable());
  }

  /**
   * The login to use in place of one whose access token a service refused, although it had time left.
   *
   * It is refreshed first, unless that happened already. During an outage this fails, and so does {@link Login.current}, because the refused token is of no use. Ask once for each refusal: a service that refuses the new token too refuses the person and not the token.
   */
  insteadOf(refused: DeviceCredentials): Promise<DeviceCredentials | null> {
    return this.#try(async () => {
      const { accessToken: token } = refused.tokens;
      const held = (await this.#open()).value;
      if (held?.tokens.accessToken === token && this.#refused?.token !== token) {
        const error = new Failure("refused", "its access token was refused, and it cannot be refreshed");
        this.#refused = { token, error };
      }
      return this.#usable();
    });
  }

  /** Stores the login of a person who has just signed in, in place of the one before. */
  signIn(login: DeviceCredentials): Promise<void> {
    return this.#try(() => this.#keeper.save(login));
  }

  /** Forgets the login, and then ends it at the provider. When only the second fails, nobody is signed in here any more. */
  signOut(): Promise<void> {
    return this.#try(() => this.#keeper.signOut());
  }

  #isRefused(login: DeviceCredentials): boolean {
    return login.tokens.accessToken === this.#refused?.token;
  }

  async #usable(): Promise<DeviceCredentials | null> {
    const login = await this.#keeper.fresh();
    // The keeper answers with the old one during an outage, for as long as that has time left.
    if (login && this.#isRefused(login)) throw this.#refused!.error;
    if (!login || hasTimeLeft(login)) return login;
    // A refresh brought back a token that has already ended. It is stored, so this spends the newest one.
    const again = await this.#keeper.fresh();
    if (!again || hasTimeLeft(again)) return again;
    throw new Failure("broken", "it was refreshed twice, and its access token had already ended");
  }

  async #try<R>(step: () => Promise<R>): Promise<R> {
    try {
      return await step();
    } catch (error) {
      // `fetch` reports a network that is away like a mistake in the program.
      const failure = error instanceof TypeError ? unreachable(error) : Failure.from(error);
      throw failure.by(this.#peer, 1);
    }
  }
}
