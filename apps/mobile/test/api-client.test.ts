import { isWalletApiMethod, type WalletEvent } from "@acf/core";
import { beforeEach, describe, expect, test, vi } from "vitest";

/**
 * The screens' wallet API on mobile (src/host/api-client.ts). In the extension every call crosses a
 * message channel to the background; here it is a direct call, so these tests check that the same
 * rules still hold: only allowlisted methods, plain-JSON copies both ways, errors keep their code.
 */
const fake = vi.hoisted(() => {
  const listeners = new Set<(e: unknown) => void>();
  const wallet = {
    stored: { name: "Account 1", tags: ["a"] },
    getState: vi.fn(async () => ({ unlocked: true })),
    getAccounts: vi.fn(async function (this: { stored: unknown }) {
      return [this.stored];
    }),
    renameAccount: vi.fn(async (_index: number, _name: unknown) => undefined),
    lock: vi.fn(async () => {
      throw Object.assign(new Error("Wallet is locked"), { code: "LOCKED" });
    }),
    // On the wallet object but not in WALLET_API_METHODS: must not be reachable.
    on: vi.fn((l: (e: unknown) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }),
    emit: (e: unknown) => listeners.forEach((l) => l(e)),
    listeners,
  };
  return { wallet, touch: vi.fn() };
});

vi.mock("../src/host/wallet", () => ({ walletReady: Promise.resolve(fake.wallet), touch: fake.touch }));

const { api, ApiError, onWalletEvent } = await import("../src/host/api-client");
const callApi = api as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  fake.wallet.listeners.clear();
});

describe("api", () => {
  test("calls the wallet and records activity for auto-lock", async () => {
    expect(await api.getState()).toEqual({ unlocked: true });
    expect(fake.touch).toHaveBeenCalledOnce();
  });

  test("methods outside the allowlist are refused before reaching the wallet", async () => {
    expect(isWalletApiMethod("on")).toBe(false);
    const err = await callApi.on!(() => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "UnknownMethod" });
    expect(fake.wallet.on).not.toHaveBeenCalled();
    expect(fake.touch).not.toHaveBeenCalled();
  });

  test("results are copies: changing them doesn't change the wallet", async () => {
    const [account] = (await api.getAccounts()) as unknown as [{ name: string }];
    account.name = "changed";
    expect(fake.wallet.stored.name).toBe("Account 1");
  });

  test("arguments are copies, as if sent as a message", async () => {
    const arg = { nested: [1] };
    await callApi.renameAccount!(0, arg);
    const received = fake.wallet.renameAccount.mock.calls[0]![1];
    expect(received).toEqual(arg);
    expect(received).not.toBe(arg);
  });

  test("undefined results arrive as null, like over a message channel", async () => {
    expect(await callApi.renameAccount!(0, "x")).toBeNull();
  });

  test("errors keep their message and code, and don't count as activity", async () => {
    const err = await api.lock().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ message: "Wallet is locked", code: "LOCKED" });
    expect(fake.touch).not.toHaveBeenCalled();
  });

  test("`api` is not a thenable, so `await api` doesn't hang", async () => {
    expect((api as unknown as { then?: unknown }).then).toBeUndefined();
    await expect(Promise.resolve(api)).resolves.toBe(api);
  });
});

describe("onWalletEvent", () => {
  const event = { type: "stateChanged", state: { unlocked: false } } as unknown as WalletEvent;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  test("delivers a copy, after the current call finishes (like a message)", async () => {
    const got: WalletEvent[] = [];
    onWalletEvent((e) => got.push(e));
    await flush();
    fake.wallet.emit(event);
    expect(got).toEqual([]);
    await flush();
    expect(got).toEqual([event]);
    expect(got[0]).not.toBe(event);
  });

  test("unsubscribe stops delivery", async () => {
    const listener = vi.fn();
    const off = onWalletEvent(listener);
    await flush();
    off();
    fake.wallet.emit(event);
    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  test("unsubscribing before the wallet is ready never subscribes", async () => {
    onWalletEvent(vi.fn())();
    await flush();
    expect(fake.wallet.listeners.size).toBe(0);
  });
});
