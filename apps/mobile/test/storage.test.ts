import { beforeEach, describe, expect, test, vi } from "vitest";

/**
 * Device storage (src/host/storage.ts) over a fake Capacitor Preferences that behaves like the
 * real plugin: string values only, and ONE current group for the whole app (configure is global).
 */
const prefs = vi.hoisted(() => {
  const groups = new Map<string, Map<string, string>>();
  const state = { group: "CapacitorStorage", failKeys: false };
  const area = () => groups.get(state.group) ?? groups.set(state.group, new Map()).get(state.group)!;
  return {
    groups,
    state,
    seed: (group: string, values: Record<string, string>) => groups.set(group, new Map(Object.entries(values))),
    Preferences: {
      configure: vi.fn(async (o: { group: string }) => {
        state.group = o.group;
      }),
      keys: vi.fn(async () => {
        if (state.failKeys) throw new Error("storage unavailable");
        return { keys: [...area().keys()] };
      }),
      get: vi.fn(async ({ key }: { key: string }) => ({ value: area().get(key) ?? null })),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        if (typeof value !== "string") throw new Error("Preferences only stores strings");
        area().set(key, value);
      }),
      remove: vi.fn(async ({ key }: { key: string }) => {
        area().delete(key);
      }),
      clear: vi.fn(async () => area().clear()),
    },
  };
});

vi.mock("@capacitor/preferences", () => ({ Preferences: prefs.Preferences }));

/** A fresh app start: the module (and its one-time move) runs again. */
async function start() {
  vi.resetModules();
  const storage = await import("../src/host/storage");
  await storage.storageReady;
  return storage;
}

const group = (name: string) => Object.fromEntries(prefs.groups.get(name) ?? []);
const VAULT = JSON.stringify({ version: 1, ct: "encrypted" });

beforeEach(() => {
  prefs.groups.clear();
  prefs.state.group = "CapacitorStorage";
  prefs.state.failKeys = false;
  vi.clearAllMocks();
});

describe("reading and writing", () => {
  test("stores JSON values and reads them back", async () => {
    const { walletPlatform } = await start();
    const vault = { version: 1, kdf: { iterations: 600_000 }, ct: "abc", device: null };
    await walletPlatform.persistent.set("vault", vault);
    expect(await walletPlatform.persistent.get("vault")).toEqual(vault);
  });

  test("a missing key is undefined, and remove deletes", async () => {
    const { walletPlatform } = await start();
    expect(await walletPlatform.persistent.get("nothing")).toBeUndefined();
    await walletPlatform.persistent.set("k", 0);
    expect(await walletPlatform.persistent.get("k")).toBe(0);
    await walletPlatform.persistent.remove("k");
    expect(await walletPlatform.persistent.get("k")).toBeUndefined();
  });

  test("wallet and screen data both go to the one 'piks' group", async () => {
    const { walletPlatform, uiLocal, PREFS_GROUP } = await start();
    await walletPlatform.persistent.set("vault", { ct: "x" });
    await uiLocal.set("ui:theme", "dark");
    expect(PREFS_GROUP).toBe("piks");
    expect(group("piks")).toEqual({ vault: '{"ct":"x"}', "ui:theme": '"dark"' });
  });

  test("the unlocked key and the screens' draft are memory only, never written to the device", async () => {
    const { walletPlatform, uiSession } = await start();
    await walletPlatform.session.set("session:vek", "secret");
    await uiSession.set("ui:draft", { view: "send" });
    expect(await walletPlatform.session.get("session:vek")).toBe("secret");
    expect(prefs.Preferences.set).not.toHaveBeenCalled();
  });
});

describe("moving 0.1.0 data into the 'piks' group", () => {
  test("a new install has nothing to move", async () => {
    await start();
    expect(prefs.Preferences.set).not.toHaveBeenCalled();
    expect(prefs.state.group).toBe("piks");
  });

  test.each(["piks.ui", "piks.wallet"])("from %s: everything is moved, and the old group emptied", async (old) => {
    prefs.seed(old, { vault: VAULT, meta: "{}", "ui:theme": '"dark"' });
    const { walletPlatform } = await start();
    expect(await walletPlatform.persistent.get("vault")).toEqual({ version: 1, ct: "encrypted" });
    expect(group("piks")).toEqual({ vault: VAULT, meta: "{}", "ui:theme": '"dark"' });
    expect(group(old)).toEqual({});
  });

  test("from both old groups", async () => {
    prefs.seed("piks.wallet", { vault: VAULT });
    prefs.seed("piks.ui", { "ui:theme": '"dark"' });
    await start();
    expect(group("piks")).toEqual({ vault: VAULT, "ui:theme": '"dark"' });
  });

  test("runs once: the next start moves nothing", async () => {
    prefs.seed("piks.ui", { vault: VAULT });
    await start();
    vi.clearAllMocks();
    await start();
    expect(prefs.Preferences.set).not.toHaveBeenCalled();
    expect(group("piks")).toEqual({ vault: VAULT });
  });

  test("interrupted after copying: the next start finishes without changing anything", async () => {
    prefs.seed("piks.ui", { vault: VAULT });
    prefs.seed("piks", { vault: VAULT }); // copied, but the old one wasn't removed yet
    await start();
    expect(group("piks")).toEqual({ vault: VAULT });
    expect(group("piks.ui")).toEqual({});
  });

  test("a different vault already in 'piks' is never overwritten, and the old one is kept", async () => {
    const newer = JSON.stringify({ version: 1, ct: "newer" });
    prefs.seed("piks", { vault: newer });
    prefs.seed("piks.ui", { vault: VAULT, "ui:theme": '"dark"' });
    await start();
    expect(group("piks")).toEqual({ vault: newer, "ui:theme": '"dark"' });
    expect(group("piks.ui")).toEqual({ vault: VAULT });
  });

  test("if the move fails, storage fails instead of looking empty", async () => {
    prefs.seed("piks.ui", { vault: VAULT });
    prefs.state.failKeys = true;
    vi.resetModules();
    const { walletPlatform, storageReady } = await import("../src/host/storage");
    await expect(storageReady).rejects.toThrow("storage unavailable");
    await expect(walletPlatform.persistent.get("vault")).rejects.toThrow("storage unavailable");
    expect(group("piks.ui")).toEqual({ vault: VAULT });
  });
});
