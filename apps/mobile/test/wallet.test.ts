import type { AcfWallet, MemoryStorage } from "@acf/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * The app's background work (src/host/wallet.ts): auto-lock, clearing the draft on lock, and
 * deleting the phone's fingerprint key when fingerprint unlock is turned off.
 * The wallet engine is the real @acf/core, with a fast password KDF so the tests run quickly.
 */
const MNEMONIC = "test test test test test test test test test test test junk";
const PASSWORD = "correct-horse-battery";
const MINUTE = 60_000;
const SECRET = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));

const fakes = vi.hoisted(() => ({
  resume: [] as Array<() => void>,
  removeKey: vi.fn(async () => {}),
  // Fresh storage for every app start (set in beforeEach); read through getters below.
  walletPlatform: null as unknown as { persistent: MemoryStorage; session: MemoryStorage },
  uiSession: null as unknown as MemoryStorage,
}));

vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn(async (event: string, cb: () => void) => {
      if (event === "resume") fakes.resume.push(cb);
      return { remove: async () => {} };
    }),
  },
}));

vi.mock("../src/host/biometric-vault", () => ({ BiometricVault: { remove: fakes.removeKey } }));

vi.mock("../src/host/storage", () => ({
  get walletPlatform() {
    return fakes.walletPlatform;
  },
  get uiSession() {
    return fakes.uiSession;
  },
}));

vi.mock("@acf/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@acf/core")>();
  return {
    ...core,
    AcfWallet: {
      create: (platform: never, options: object) => core.AcfWallet.create(platform, { ...options, pbkdf2Iterations: 1_000 }),
    },
  };
});

type Host = typeof import("../src/host/wallet");
let host: Host;
let wallet: AcfWallet;

/** A fresh app start with an unlocked wallet. */
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.resetModules();
  fakes.resume.length = 0;
  fakes.removeKey.mockClear();
  const { MemoryStorage } = await vi.importActual<typeof import("@acf/core")>("@acf/core");
  fakes.walletPlatform = { persistent: new MemoryStorage(), session: new MemoryStorage() };
  fakes.uiSession = new MemoryStorage();
  host = await import("../src/host/wallet");
  wallet = await host.walletReady;
  await wallet.importWallet(MNEMONIC, PASSWORD);
  await vi.advanceTimersByTimeAsync(0); // let the background listener attach
  host.touch();
});

afterEach(() => {
  vi.useRealTimers();
});

const unlocked = async () => (await wallet.getState()).unlocked;

describe("auto-lock", () => {
  test("locks after 15 minutes without wallet activity", async () => {
    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1_000);
    expect(await unlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await unlocked()).toBe(false);
  });

  test("each wallet call restarts the 15 minutes", async () => {
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    host.touch();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await unlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(await unlocked()).toBe(false);
  });

  test("back from the background after 15 minutes: locks at once (timers don't run in the background)", async () => {
    expect(fakes.resume).toHaveLength(1);
    vi.setSystemTime(Date.now() + 16 * MINUTE); // the clock moved, the timer didn't fire
    fakes.resume[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(await unlocked()).toBe(false);
  });

  test("back from the background after 5 minutes: stays unlocked", async () => {
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    fakes.resume[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(await unlocked()).toBe(true);
  });

  test("locking by hand doesn't leave a timer that fires later", async () => {
    await wallet.lock();
    await wallet.unlock(PASSWORD); // no touch(): nothing should lock it on the old timer
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(await unlocked()).toBe(true);
  });
});

describe("on lock", () => {
  test("the screens' draft (a half-filled send) is forgotten", async () => {
    await fakes.uiSession.set("ui:draft", { view: "send", savedAt: Date.now() });
    await wallet.lock();
    await vi.advanceTimersByTimeAsync(0);
    expect(await fakes.uiSession.get("ui:draft")).toBeUndefined();
  });
});

describe("phone fingerprint key", () => {
  test("deleted when fingerprint unlock is turned off", async () => {
    await wallet.enableDeviceUnlock(PASSWORD, SECRET);
    await wallet.disableDeviceUnlock();
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.removeKey).toHaveBeenCalledOnce();
  });

  test("deleted when the wallet is reset", async () => {
    await wallet.enableDeviceUnlock(PASSWORD, SECRET);
    await wallet.resetWallet();
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.removeKey).toHaveBeenCalledOnce();
  });

  test("kept while turning it on, and on lock and unlock", async () => {
    await wallet.enableDeviceUnlock(PASSWORD, SECRET);
    await wallet.lock();
    await wallet.unlockWithDeviceKey(SECRET);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.removeKey).not.toHaveBeenCalled();
  });

  test("never touched when fingerprint unlock was never on", async () => {
    await wallet.lock();
    await wallet.unlock(PASSWORD);
    await vi.advanceTimersByTimeAsync(0);
    expect(fakes.removeKey).not.toHaveBeenCalled();
  });
});

