import { describe, expect, it } from "vitest";
import { Interface, ZeroHash, type AbstractProvider } from "ethers";
import { TransactionDecoder } from "../../src/tx/decode";

const CONTRACT = "0xE2B1c3a3abC950c294657E4E3CfAaDB9dEc0fa31";
const IMPL = "0x1111111111111111111111111111111111111111";
const ABI = [
  "function contribute(uint256 usdtAmount, uint256 minACFToStake, uint256 deadline)",
  "function batch((address to, uint256 amount)[] items)",
];
const iface = new Interface(ABI);
const contributeData = iface.encodeFunctionData("contribute", [5_000_000_000n, 4909043646640038803599n, 1796213614n]);

function provider(implementation?: string): AbstractProvider {
  return {
    getStorage: async (_a: string, slot: string) =>
      implementation && slot.startsWith("0x3608") ? `0x${implementation.slice(2).toLowerCase().padStart(64, "0")}` : ZeroHash,
  } as unknown as AbstractProvider;
}

function fetcher(routes: Record<string, unknown>, calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    const hit = Object.entries(routes).find(([k]) => url.includes(k));
    return { ok: !!hit, status: hit ? 200 : 404, json: async () => hit?.[1] };
  };
}

const sourcify = {
  abi: iface.fragments.map((f) => JSON.parse(f.format("json"))),
  userdoc: { methods: { "contribute(uint256,uint256,uint256)": { notice: "Contribute USDT and stake ACF" } } },
  devdoc: { methods: { "contribute(uint256,uint256,uint256)": { params: { deadline: "Unix time after which it reverts" } } } },
};

describe("TransactionDecoder (MetaMask-style)", () => {
  it("uses the verified Sourcify ABI with input names and NatSpec", async () => {
    const d = new TransactionDecoder(fetcher({ [`/80002/${CONTRACT}`]: sourcify, "4byte": { results: [] } }));
    const r = await d.decode({ data: contributeData, to: CONTRACT, chainId: 80002, provider: provider() });
    expect(r).toMatchObject({ name: "contribute", source: "sourcify", description: "Contribute USDT and stake ACF" });
    expect(r!.params.map((p) => [p.name, p.value])).toEqual([
      ["usdtAmount", "5000000000"],
      ["minACFToStake", "4909043646640038803599"],
      ["deadline", "1796213614"],
    ]);
    expect(r!.params[2]!.description).toBe("Unix time after which it reverts");
  });

  it("decodes against the implementation behind an EIP-1967 proxy", async () => {
    const calls: string[] = [];
    const d = new TransactionDecoder(fetcher({ [`/1/${IMPL}`]: sourcify }, calls));
    const r = await d.decode({ data: contributeData, to: CONTRACT, chainId: 1, provider: provider(IMPL) });
    expect(r?.source).toBe("sourcify");
    expect(calls.some((u) => u.includes(IMPL))).toBe(true);
  });

  it("falls back to the oldest 4byte name with Param #n inputs", async () => {
    const d = new TransactionDecoder(
      fetcher({
        "4byte": {
          results: [
            { created_at: "2024-05-01T00:00:00Z", text_signature: "spoofed(uint256,uint256,uint256)" },
            { created_at: "2020-01-01T00:00:00Z", text_signature: "contribute(uint256,uint256,uint256)" },
          ],
        },
      }),
    );
    const r = await d.decode({ data: contributeData, to: CONTRACT, chainId: 137, provider: provider() });
    expect(r).toMatchObject({ name: "contribute", source: "4byte" });
    expect(r!.params.map((p) => p.name)).toEqual(["Param #1", "Param #2", "Param #3"]);
  });

  it("shows arrays and tuples as nested items", async () => {
    const data = iface.encodeFunctionData("batch", [[[IMPL, 7n]]]);
    const d = new TransactionDecoder(fetcher({ [`/1/${CONTRACT}`]: sourcify }));
    const r = await d.decode({ data, to: CONTRACT, chainId: 1, provider: provider() });
    expect(r!.params[0]).toMatchObject({ name: "items", value: "1 item" });
    expect(r!.params[0]!.children![0]!.children!.map((c) => [c.name, c.value])).toEqual([
      ["to", IMPL],
      ["amount", "7"],
    ]);
  });

  it("returns null when nothing knows the function, and for non-calls", async () => {
    const d = new TransactionDecoder(fetcher({}));
    expect(await d.decode({ data: contributeData, to: CONTRACT, chainId: 1, provider: provider() })).toBeNull();
    expect(await d.decode({ data: "0x", to: CONTRACT, chainId: 1, provider: provider() })).toBeNull();
  });
});
