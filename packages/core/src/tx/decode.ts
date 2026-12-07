import { FunctionFragment, Interface, getAddress, isAddress, type AbstractProvider, type ParamType, type Result } from "ethers";
import type { DecodedCall, DecodedParam } from "../types";

/**
 * Turns contract-call data into a function name and named inputs for the confirm screen.
 * Same approach as MetaMask (app/scripts/lib/transaction/decode):
 *   1. if the contract is a standard proxy, use its implementation address;
 *   2. ask Sourcify for the verified ABI (real input names + NatSpec descriptions);
 *   3. otherwise ask 4byte.directory for the function name (oldest match; inputs "Param #1"…).
 * Only the contract address, chain id and 4-byte function selector leave the device.
 */

/** EIP-1967 and the older OpenZeppelin (zeppelinos) implementation slots. */
const IMPLEMENTATION_SLOTS = [
  "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3",
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
];

const SOURCIFY = "https://sourcify.dev/server/v2/contract";
const FOUR_BYTE = "https://www.4byte.directory/api/v1/signatures/?hex_signature=";
const TIMEOUT_MS = 8_000;
/** Deeply nested or huge arrays would make the screen unreadable; cut them off. */
const MAX_CHILDREN = 50;

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

interface NatSpecMethod {
  notice?: string;
  details?: string;
  params?: Record<string, string>;
}
interface SourcifyContract {
  abi?: unknown[];
  userdoc?: { methods?: Record<string, NatSpecMethod> };
  devdoc?: { methods?: Record<string, NatSpecMethod> };
}

export class TransactionDecoder {
  /** Per session: contract → Sourcify data (null = not verified there). */
  private sourcify = new Map<string, Promise<SourcifyContract | null>>();
  private fourByte = new Map<string, Promise<string | null>>();

  constructor(private fetcher: Fetch = (url, init) => fetch(url, init)) {}

  async decode(req: { data: string; to: string; chainId: number; provider: AbstractProvider }): Promise<DecodedCall | null> {
    const data = req.data.toLowerCase();
    if (!/^0x[0-9a-f]{8}/.test(data) || !isAddress(req.to)) return null;
    const selector = data.slice(0, 10);

    const implementation = await proxyImplementation(req.provider, req.to).catch(() => null);
    const address = implementation ?? getAddress(req.to);

    const [verified, signature] = await Promise.allSettled([
      this.sourcifyContract(req.chainId, address),
      this.fourByteSignature(selector),
    ]);

    if (verified.status === "fulfilled" && verified.value) {
      const decoded = decodeWithSourcify(verified.value, data);
      if (decoded) return decoded;
    }
    if (signature.status === "fulfilled" && signature.value) {
      return decodeWithSignature(signature.value, data);
    }
    return null;
  }

  private sourcifyContract(chainId: number, address: string): Promise<SourcifyContract | null> {
    const key = `${chainId}:${address.toLowerCase()}`;
    let hit = this.sourcify.get(key);
    if (!hit) {
      hit = this.getJson<SourcifyContract>(`${SOURCIFY}/${chainId}/${address}?fields=abi,userdoc,devdoc`).then((c) =>
        c && Array.isArray(c.abi) ? c : null,
      );
      this.sourcify.set(key, hit);
      hit.catch(() => this.sourcify.delete(key)); // network error: try again next time
    }
    return hit;
  }

  private fourByteSignature(selector: string): Promise<string | null> {
    let hit = this.fourByte.get(selector);
    if (!hit) {
      hit = this.getJson<{ results?: { created_at: string; text_signature: string }[] }>(`${FOUR_BYTE}${selector}`).then((r) => {
        const results = [...(r?.results ?? [])];
        if (!results.length) return null;
        // Like MetaMask: the oldest registration wins; later ones are often spoofed collisions.
        results.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
        return results[0]!.text_signature;
      });
      this.fourByte.set(selector, hit);
      hit.catch(() => this.fourByte.delete(selector));
    }
    return hit;
  }

  /** null on 404 (not found); throws on network errors so the miss is not cached. */
  private async getJson<T>(url: string): Promise<T | null> {
    const res = await this.fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  }
}

/** Implementation address behind an EIP-1967 / OpenZeppelin proxy, or null. */
export async function proxyImplementation(provider: AbstractProvider, address: string): Promise<string | null> {
  const slots = await Promise.all(IMPLEMENTATION_SLOTS.map((slot) => provider.getStorage(address, slot)));
  const found = slots.find((s) => BigInt(s) !== 0n);
  return found ? getAddress(`0x${found.slice(-40)}`) : null;
}

function decodeWithSourcify(contract: SourcifyContract, data: string): DecodedCall | null {
  let iface: Interface;
  let fn: FunctionFragment | null;
  try {
    iface = new Interface(contract.abi as never);
    fn = iface.getFunction(data.slice(0, 10));
  } catch {
    return null;
  }
  if (!fn) return null;
  let values: Result;
  try {
    values = iface.decodeFunctionData(fn, data);
  } catch {
    return null;
  }
  const signature = fn.format("sighash");
  const userDoc = contract.userdoc?.methods?.[signature];
  const devDoc = contract.devdoc?.methods?.[signature];
  const docs = (name: string) => userDoc?.params?.[name] ?? devDoc?.params?.[name];
  return {
    name: fn.name,
    description: text(userDoc?.notice ?? devDoc?.details),
    params: fn.inputs.map((input, i) => toParam(input, values[i], input.name || `Param #${i + 1}`, docs(input.name))),
    source: "sourcify",
  };
}

function decodeWithSignature(textSignature: string, data: string): DecodedCall | null {
  try {
    const fn = FunctionFragment.from(`function ${textSignature}`);
    const values = new Interface([fn]).decodeFunctionData(fn, data);
    return {
      name: fn.name,
      params: fn.inputs.map((input, i) => toParam(input, values[i], `Param #${i + 1}`)),
      source: "4byte",
    };
  } catch {
    return null; // the name does not fit this data: show the raw data instead
  }
}

function toParam(input: ParamType, value: unknown, name: string, description?: string): DecodedParam {
  const param: DecodedParam = { name: text(name) ?? name, type: input.type, value: "", description: text(description) };
  if (input.isArray()) {
    const items = [...(value as unknown[])];
    param.value = `${items.length} item${items.length === 1 ? "" : "s"}`;
    param.children = items.slice(0, MAX_CHILDREN).map((v, i) => toParam(input.arrayChildren, v, `Item ${i + 1}`));
  } else if (input.isTuple()) {
    const items = value as unknown[];
    param.children = input.components.slice(0, MAX_CHILDREN).map((c, i) => toParam(c, items[i], c.name || `Param #${i + 1}`));
  } else if (input.type === "address") {
    param.value = getAddress(String(value));
  } else {
    param.value = typeof value === "bigint" || typeof value === "boolean" ? value.toString() : String(value);
  }
  return param;
}

/** Contract-supplied text: single line, no control characters, bounded length. */
function text(s: unknown): string | undefined {
  if (typeof s !== "string") return undefined;
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, 300) : undefined;
}
