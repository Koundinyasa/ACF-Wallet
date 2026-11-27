#!/usr/bin/env node
import { resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { AcfWallet, LogsHistorySource, MemoryStorage } from "@acf/core";
import { Command } from "commander";
import { formatUnits } from "ethers";
import { FileStorage } from "./file-storage";

/**
 * Developer CLI over @acf/core. Same code the extension runs, with file storage instead of chrome.storage.
 *
 *   pnpm cli create
 *   pnpm cli use-network 31337
 *   pnpm cli balance
 *   pnpm cli send --to 0x... --amount 0.1
 *
 * Password: --password, the ACF_PASSWORD env var, or an interactive prompt.
 */
const program = new Command()
  .name("acf")
  .description("PIKS developer CLI")
  .option("-s, --state <file>", "wallet state file", ".acf-cli-state.json")
  .option("-p, --password <password>", "wallet password (or set ACF_PASSWORD)");

async function open(): Promise<AcfWallet> {
  const { state } = program.opts<{ state: string }>();
  return AcfWallet.create(
    { persistent: new FileStorage(resolve(state)), session: new MemoryStorage() },
    { historySource: new LogsHistorySource() },
  );
}

async function password(confirm = false): Promise<string> {
  const given = program.opts<{ password?: string }>().password ?? process.env.ACF_PASSWORD;
  if (given) return given;
  const rl = createInterface({ input: stdin, output: stdout });
  const pw = await rl.question("Password: ");
  if (confirm && (await rl.question("Repeat password: ")) !== pw) {
    rl.close();
    throw new Error("Passwords do not match");
  }
  rl.close();
  return pw;
}

async function unlocked(): Promise<AcfWallet> {
  const w = await open();
  await w.unlock(await password());
  return w;
}

const print = (v: unknown) => console.log(typeof v === "string" ? v : JSON.stringify(v, null, 2));

program
  .command("create")
  .description("create a new wallet with an 18-word recovery phrase")
  .action(async () => {
    const w = await open();
    const { phrase } = await w.createWallet(await password(true));
    console.log("\nWrite down these 18 words, in order. They are the only way to recover this wallet:\n");
    phrase.forEach((word, i) => console.log(`${String(i + 1).padStart(2)}. ${word}`));
    console.log(`\nAddress: ${(await w.getState()).selectedAddress}`);
  });

program
  .command("import")
  .description("import a wallet from a recovery phrase")
  .requiredOption("--phrase <words>", "12-24 word recovery phrase in quotes")
  .action(async (opts: { phrase: string }) => {
    const w = await open();
    await w.importWallet(opts.phrase, await password(true));
    print(await w.getAccounts());
  });

program.command("status").action(async () => print(await (await open()).getState()));

program.command("accounts").action(async () => print(await (await unlocked()).getAccounts()));

program.command("add-account").action(async () => print(await (await unlocked()).addAccount()));

program
  .command("import-key <privateKey>")
  .description("import an account from a private key")
  .action(async (key: string) => print(await (await unlocked()).importPrivateKey(key)));

program
  .command("select <address>")
  .action(async (address: string) => {
    await (await unlocked()).selectAccount(address);
    console.log(`Selected ${address}`);
  });

program.command("networks").action(async () => {
  const w = await open();
  const current = (await w.getState()).chainId;
  for (const n of await w.getNetworks()) console.log(`${n.chainId === current ? "*" : " "} ${n.chainId}\t${n.name}\t${n.rpcUrls[0]}`);
});

program
  .command("price")
  .description("live prices: ETH, BTC, POL, BNB (Chainlink) and ACF (its pool), no password needed")
  .action(async () => {
    const w = await open();
    const coins = await w.getCoinPrices();
    for (const c of Object.values(coins)) {
      const ago = Math.round((Date.now() - c.updatedAt) / 1000);
      console.log(`1 ${c.symbol.padEnd(3)} = $${c.price}  (Chainlink, updated ${ago} s ago)`);
    }
    const p = await w.getAcfPrice();
    console.log(`1 ${p.symbol} = ${p.price} ${p.quote}`);
    console.log(`pool ${p.pool} on chain ${p.chainId}, read ${new Date(p.updatedAt).toISOString()}`);
    const started = Date.now();
    const c = await w.getAcfPriceChanges();
    console.log(`changes as of ${new Date(c.asOf * 1000).toISOString()} (latest block ${c.latestBlock}):`);
    for (const x of Object.values(c.windows)) {
      const sign = x.changePct.startsWith("-") ? "" : "+";
      console.log(
        `  ${x.window.padEnd(3)} ${sign}${x.changePct}%  then ${x.then} @ block ${x.block} (${new Date(x.blockTime * 1000).toISOString()})${x.sinceLaunch ? "  since launch" : ""}`,
      );
    }
    console.log(`  ${w.priceHistory.calls} archive RPC calls, ${Date.now() - started} ms`);
  });

program
  .command("btc [network]")
  .description("Bitcoin address, balance, fees and recent activity (network: btc | btc-testnet4)")
  .action(async (network?: string) => {
    const w = await unlocked();
    const id = (network ?? "btc") as "btc" | "btc-testnet4";
    const b = await w.getBtcBalance(undefined, id);
    const f = await w.getBtcFees(id);
    console.log(`${id}  ${b.address}`);
    console.log(`balance ${b.formatted} ${b.symbol} (confirmed ${b.confirmed} sats, unconfirmed ${b.unconfirmed} sats)`);
    console.log(`fees sat/vB: slow ${f.slow}, normal ${f.normal}, fast ${f.fast}`);
    for (const t of (await w.getBtcActivity(undefined, id)).slice(0, 5)) {
      console.log(`  ${t.direction.padEnd(4)} ${formatUnits(BigInt(t.value), 8)} ${b.symbol}  ${t.status}  ${t.txid}`);
    }
  });

program
  .command("use-network <chainId>")
  .action(async (chainId: string) => {
    await (await open()).switchNetwork(Number(chainId));
    console.log(`Switched to ${chainId}`);
  });

program
  .command("balance [address]")
  .action(async (address?: string) => {
    const w = await unlocked();
    for (const b of await w.getBalances(address)) console.log(`${b.symbol.padEnd(8)} ${b.formatted}`);
  });

program
  .command("import-token <address>")
  .action(async (address: string) => print(await (await unlocked()).importToken(address)));

program
  .command("estimate")
  .requiredOption("--to <address>")
  .requiredOption("--amount <amount>")
  .option("--token <address>", "ERC-20 contract (omit for the native coin)")
  .action(async (o: { to: string; amount: string; token?: string }) => {
    const w = await unlocked();
    const from = (await w.getState()).selectedAddress!;
    print(await w.estimateSend({ from, ...o }));
  });

program
  .command("send")
  .requiredOption("--to <address>")
  .requiredOption("--amount <amount>")
  .option("--token <address>", "ERC-20 contract (omit for the native coin)")
  .option("--wait", "wait for confirmation")
  .action(async (o: { to: string; amount: string; token?: string; wait?: boolean }) => {
    const w = await unlocked();
    const from = (await w.getState()).selectedAddress!;
    const fee = await w.estimateSend({ from, ...o });
    console.log(`Max network fee: ${fee.maxFeeFormatted}`);
    const { hash } = await w.send({ from, to: o.to, amount: o.amount, token: o.token });
    console.log(`Sent: ${hash}`);
    if (o.wait) {
      const r = await w.tx.waitFor(hash, (await w.getState()).chainId, from);
      console.log(`Status: ${r?.status}`);
    }
  });

program.command("activity").action(async () => {
  const w = await unlocked();
  await w.refreshPendingTransactions();
  for (const r of await w.getActivity()) {
    console.log(
      `${new Date(r.timestamp).toISOString()}  ${r.direction.padEnd(4)} ${formatUnits(r.value, r.decimals)} ${r.symbol}  ${r.status}  ${r.hash}`,
    );
  }
});

program.command("reveal").description("show the recovery phrase").action(async () => {
  const w = await open();
  print((await w.revealPhrase(await password())).join(" "));
});

program.command("reset").description("delete the wallet from the state file").action(async () => {
  await (await open()).resetWallet();
  console.log("Wallet removed. Only the recovery phrase can restore it.");
});

// `pnpm cli -- <args>` forwards a literal "--"; drop it so commands and flags parse normally.
const argv = process.argv.slice(2);
if (argv[0] === "--") argv.shift();

program.parseAsync(argv, { from: "user" }).catch((err) => {
  console.error(`Error: ${err?.message ?? err}`);
  process.exit(1);
});
