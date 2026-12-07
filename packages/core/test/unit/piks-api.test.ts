import { describe, expect, test } from "vitest";
import { AcfWallet, PiksApi, decimalString, memoryPlatform } from "../../src";
import { FAST_KDF, PASSWORD, TEST_ACCOUNTS, TEST_MNEMONIC } from "../helpers/fixtures";

const BASE = "https://api.piks.test";
const ME = TEST_ACCOUNTS[0]!;
const OTHER = "0xd0b78357bF0C537eCb5B5cE7814B5A1689eE81A8";
const MUSDT = "0x81CDeE2e6762F330BC08e8741c691deD12585Cff";
const SPAM = "0x6438e95474ccedcc05ecd9eea7a318dcbd3a3c3c";
const UNPRICED = "0x1111111111111111111111111111111111111111";
const HASH = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

function fakeApi(routes: { tokens?: unknown; history?: unknown }, calls: string[] = []) {
  return new PiksApi(BASE, async (url) => {
    calls.push(url);
    const body = url.includes("/v1/tokens") ? routes.tokens : url.includes("/v1/history") ? routes.history : undefined;
    return { ok: body !== undefined, status: body !== undefined ? 200 : 502, json: async () => body };
  });
}

const token = (over: Record<string, unknown>) => ({
  address: MUSDT.toLowerCase(),
  symbol: "mUSDT",
  name: "TESTNET MockUSDT",
  decimals: 6,
  balance: "5000000000",
  logo: null,
  priceUsd: null,
  suspicious: false,
  ...over,
});

async function wallet(api: PiksApi, chainId = 80002) {
  const w = await AcfWallet.create(memoryPlatform(), { pbkdf2Iterations: FAST_KDF, defaultChainId: chainId, piksApi: api });
  await w.importWallet(TEST_MNEMONIC, PASSWORD);
  return w;
}

describe("PIKS API client", () => {
  test("checks every token it is given and keeps only our own logo URLs", async () => {
    const api = fakeApi({
      tokens: {
        tokens: [
          token({ address: null, symbol: "POL", name: "Amoy POL", decimals: 18, balance: "711761774107635200" }),
          token({ logo: `${BASE}/v1/logo?u=https%3A%2F%2Fstatic.alchemyapi.io%2Fa.png`, priceUsd: 3.1e-9 }),
          token({ address: OTHER, logo: "https://evil.example/track.png" }),
          token({ address: "0x123", symbol: "BAD" }),
          token({ address: UNPRICED, decimals: 99 }),
          token({ address: UNPRICED, balance: "-5" }),
          token({ address: UNPRICED, symbol: "‮​" }),
        ],
      },
    });
    const list = await api.tokens(80002, ME);
    expect(list.map((t) => [t.address, t.symbol, t.logo !== null, t.price])).toEqual([
      [null, "POL", false, null],
      [MUSDT, "mUSDT", true, "0.0000000031"],
      [OTHER, "mUSDT", false, null],
    ]);
  });

  test("turns transfers into activity, leaving out scams and transfers that are not ours", async () => {
    const api = fakeApi({
      history: {
        transfers: [
          { hash: HASH(1), from: OTHER, to: ME, token: MUSDT, symbol: "mUSDT", value: "5000000000", decimals: 6, timestamp: 2000, suspicious: false },
          { hash: HASH(2), from: ME, to: OTHER, token: null, symbol: "POL", value: "100", decimals: 18, timestamp: 1000, suspicious: false },
          { hash: HASH(3), from: OTHER, to: ME, token: SPAM, symbol: "Р О Ⅼ", value: "1", decimals: 18, timestamp: 3000, suspicious: true },
          { hash: HASH(4), from: OTHER, to: OTHER, token: null, symbol: "POL", value: "1", decimals: 18, timestamp: 1, suspicious: false },
          { hash: "0xnope", from: OTHER, to: ME, token: null, symbol: "POL", value: "1", decimals: 18, timestamp: 1, suspicious: false },
        ],
      },
    });
    const records = await api.history(80002, ME);
    expect(records.map((r) => [r.hash, r.direction, r.token, r.value])).toEqual([
      [HASH(1), "in", MUSDT, "5000000000"],
      [HASH(2), "out", null, "100"],
    ]);
  });

  test("names the extension in a header (Chrome sends no Origin from a service worker)", async () => {
    let seen: Record<string, string> | undefined;
    const api = new PiksApi(BASE, async (_url, init) => {
      seen = init?.headers;
      return { ok: true, status: 200, json: async () => ({ tokens: [] }) };
    }, Date.now, "chrome-extension://abc");
    await api.tokens(80002, ME);
    expect(seen?.["x-piks-extension"]).toBe("chrome-extension://abc");
  });

  test("reuses a fresh answer instead of calling again", async () => {
    const calls: string[] = [];
    const api = fakeApi({ tokens: { tokens: [] } }, calls);
    await api.tokens(80002, ME);
    await api.tokens(80002, ME.toLowerCase());
    expect(calls).toHaveLength(1);
  });

  test("writes prices without exponents", () => {
    expect(decimalString(0.25)).toBe("0.25");
    expect(decimalString(3.1330315251144714e-9)).toBe("0.00000000313303152511");
    expect(decimalString(-1)).toBeNull();
    expect(decimalString("1")).toBeNull();
  });
});

describe("wallet with the PIKS API", () => {
  test("auto-adds held tokens on a test network, never scams, and remembers removals", async () => {
    const api = fakeApi({
      tokens: { tokens: [token({}), token({ address: SPAM, symbol: "POL", suspicious: true })] },
    });
    const w = await wallet(api);
    await w.getPrices(); // runs token detection without needing the blockchain
    expect((await w.getTokens()).map((t) => t.address)).toEqual([MUSDT]);

    await w.removeToken(MUSDT);
    (api as unknown as { cache: Map<string, unknown> }).cache.clear();
    await w.getPrices();
    expect(await w.getTokens()).toEqual([]);
  });

  test("on mainnets adds only priced tokens, and fills in prices our own sources lack", async () => {
    const api = fakeApi({
      tokens: {
        tokens: [
          token({ address: OTHER, symbol: "LINK", name: "Chainlink", decimals: 18, priceUsd: 14.5 }),
          token({ address: UNPRICED, symbol: "FREE", name: "Claim free.xyz", priceUsd: null }),
        ],
      },
    });
    // Ethereum mainnet: no ACF pool and Chainlink lives on Polygon, so stub the coin prices.
    const w = await wallet(api, 1);
    (w as unknown as { prices: { prices: () => Promise<Record<string, string>> } }).prices.prices = async () => ({ native: "1566" });
    const prices = await w.getPrices();
    expect(prices).toEqual({ native: "1566", [OTHER.toLowerCase()]: "14.5" });
    expect((await w.getTokens()).map((t) => t.symbol)).toEqual(["USDT", "USDC", "LINK"]); // built-in stablecoins, then the detected one
  });

  test("merges server history into activity and keeps working when the server is down", async () => {
    const api = fakeApi({
      history: {
        transfers: [{ hash: HASH(7), from: OTHER, to: ME, token: null, symbol: "POL", value: "5", decimals: 18, timestamp: 5, suspicious: false }],
      },
    });
    const w = await wallet(api);
    expect((await w.getActivity()).map((r) => r.hash)).toEqual([HASH(7)]);

    const down = await wallet(fakeApi({}));
    expect(await down.getActivity()).toEqual([]);
    await expect(down.getPrices()).resolves.toEqual({});
  });
});
