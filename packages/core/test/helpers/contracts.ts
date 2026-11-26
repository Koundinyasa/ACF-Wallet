import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ContractFactory, type ContractRunner } from "ethers";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let compiled: { abi: unknown[]; bytecode: string } | null = null;

/** Compiles MockERC20.sol with solc-js (no network needed). */
export function mockErc20Artifact() {
  if (compiled) return compiled;
  const solc = require("solc");
  const input = {
    language: "Solidity",
    sources: { "MockERC20.sol": { content: readFileSync(join(here, "MockERC20.sol"), "utf8") } },
    settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors ?? []).filter((e: { severity: string }) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e: { formattedMessage: string }) => e.formattedMessage).join("\n"));
  const c = out.contracts["MockERC20.sol"].MockERC20;
  compiled = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
  return compiled;
}

export async function deployMockErc20(runner: ContractRunner, name: string, symbol: string, decimals: number, supply: bigint) {
  const { abi, bytecode } = mockErc20Artifact();
  const factory = new ContractFactory(abi as never, bytecode, runner);
  const contract = await factory.deploy(name, symbol, decimals, supply);
  await contract.waitForDeployment();
  return contract;
}
