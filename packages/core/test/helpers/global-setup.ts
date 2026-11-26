import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Starts a local chain for integration tests, unless CHAIN_RPC_URL points at one already
 * (e.g. `anvil` from Foundry: `CHAIN_RPC_URL=http://127.0.0.1:8545 pnpm test:integration`).
 */
const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.CHAIN_PORT ?? 8546);
let node: ChildProcess | undefined;

async function waitForRpc(url: string, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      });
      if (res.ok) return;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  throw new Error(`Local chain did not start at ${url}`);
}

export async function setup() {
  if (process.env.CHAIN_RPC_URL) {
    await waitForRpc(process.env.CHAIN_RPC_URL, 5_000);
    return;
  }
  const url = `http://127.0.0.1:${PORT}`;
  node = spawn(
    process.execPath,
    [join(here, "../../node_modules/hardhat/internal/cli/cli.js"), "node", "--port", String(PORT), "--config", join(here, "hardhat.config.cjs")],
    { cwd: here, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HARDHAT_DISABLE_TELEMETRY_PROMPT: "true" } },
  );
  node.stderr?.on("data", (d) => process.stderr.write(`[hardhat] ${d}`));
  process.env.CHAIN_RPC_URL = url;
  await waitForRpc(url);
}

export async function teardown() {
  node?.kill("SIGTERM");
}
