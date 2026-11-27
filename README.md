# PIKS

A self-custodial crypto wallet for **EVM chains and Bitcoin**, shipped as a Chrome / Brave extension (Manifest V3). Keys are created and encrypted on the user's device and never leave it.

All wallet logic lives in a platform-independent TypeScript package (`@acf/core`), so the extension, the developer CLI, the tests and a future mobile app share one engine.

> [!WARNING]
> PIKS has **not had an external security audit**. Use test networks and small amounts until it has.

---

## Contents

- [Features](#features)
- [Repository structure](#repository-structure)
- [Prerequisites](#prerequisites)
- [Getting started](#getting-started)
- [Running locally](#running-locally)
- [Scripts](#scripts)
- [Testing](#testing)
- [Architecture](#architecture)
- [Security model](#security-model)
- [Configuration](#configuration)
- [Development guide](#development-guide)
- [Troubleshooting](#troubleshooting)
- [Roadmap](#roadmap)
- [Reporting security issues](#reporting-security-issues)

---

## Features

| Area | What's included |
| --- | --- |
| **Wallet** | Create (18-word recovery phrase), import (12–24 words), backup with a word quiz, multiple accounts, extra recovery phrases, imported private keys, account details (reveal keys or phrase with password) |
| **Unlock** | Password (with increasing delays after wrong attempts), optional **Touch ID / Windows Hello** via passkeys (WebAuthn PRF), auto-lock after 15 minutes |
| **Networks** | Ethereum, Sepolia, Polygon, Polygon Amoy, BNB Chain, Bitcoin, Bitcoin Testnet4; custom EVM networks |
| **Assets** | Native and ERC-20 balances with USD values and a USD total, token import. Live prices for **ETH, BTC, POL and BNB** from Chainlink feeds (on-chain, no API key), and the **ACF** price from its pool with 24H / 7D / 1M change. Test networks show no USD value |
| **Send** | EVM and Bitcoin, **Max**, live balance validation, review screen, editable network fee (Low / Market / Aggressive / Advanced), plain-language errors |
| **Address book** | Contacts with nicknames per network, and a picker on Send with **Recent · My wallets · Address book** |
| **Token screen** | Tap any coin or token on Home: balance, USD value and price, Send, Receive, Swap (coming soon), More, and its transactions filtered by All / Receive / Send / Pending |
| **Explore** | **Audit** opens a token's security report on [GoPlus](https://gopluslabs.io) or [CertiK Skynet](https://skynet.certik.com) (Ethereum, BNB Chain, Polygon). **RWA** and **Gamify** are coming soon |
| **Receive** | Addresses per network with QR codes |
| **dApps** | EIP-1193 provider with EIP-6963 discovery: connect, `personal_sign`, EIP-712 v4, transactions, switch/add network, watch asset. Warnings for unlimited approvals and permits; blind signing is refused |
| **Display** | Toolbar popup, side panel, full tab, "reopen where you left off", toolbar badge for pending confirmations |

---

## Repository structure

A [pnpm](https://pnpm.io) workspace orchestrated with [Turborepo](https://turbo.build).

```
acf-wallet/
├── packages/
│   └── core/            @acf/core       All wallet logic: vault, keyring, networks, tokens,
│                                         transactions, gas, Bitcoin, prices, address book,
│                                         dApp (EIP-1193) handling. No browser APIs.
├── apps/
│   ├── extension/       @acf/extension  Chrome / Brave MV3 extension built with WXT
│   ├── cli/             @acf/cli        The same wallet from the terminal (for development)
│   └── test-dapp/       @acf/test-dapp  A bare web page for testing dApp flows
├── package.json         Root scripts (fan out through Turborepo)
├── pnpm-workspace.yaml
├── turbo.json
└── tsconfig.base.json   Shared strict TypeScript settings
```

Inside the two main packages:

| Path | What it contains |
| --- | --- |
| `packages/core/src/wallet.ts` | `AcfWallet`, the facade that implements every wallet operation |
| `packages/core/src/api.ts` | `WalletApi`, the contract between UI and wallet, plus the allowlist of callable methods |
| `packages/core/src/crypto/` | Vault encryption (PBKDF2 + AES-256-GCM) and passkey verification |
| `packages/core/src/keyring/` | BIP-39 phrases, HD derivation (EVM and Bitcoin), signing |
| `packages/core/src/rpc/` | EIP-1193 router for dApps, with drainer warnings |
| `packages/core/test/` | Unit tests, integration tests (local chain), fixtures |
| `apps/extension/entrypoints/` | `background.ts` (service worker), `inpage` + `bridge` content scripts, `popup/`, `sidepanel/`, `approval/` |
| `apps/extension/lib/` | Messaging client, UI helpers, theme, passkey client, side-panel control |
| `apps/extension/e2e/` | Playwright end-to-end tests |

---

## Prerequisites

- **Node.js 20 or later**
- **pnpm 10**: enable it through Corepack, which ships with Node:
  ```bash
  corepack enable
  ```
- **Chrome or Brave**, for loading the extension
- *Optional:* [Foundry](https://book.getfoundry.sh) (`anvil`) as an alternative local chain to Hardhat

---

## Getting started

### 1. Clone and install

```bash
git clone https://github.com/vikasblockchain/ACF-Wallet.git
cd ACF-Wallet
pnpm install
```

### 2. Build the extension

```bash
pnpm build
```

The unpacked extension is written to `apps/extension/.output/chrome-mv3`.

### 3. Load it in the browser

1. Open `chrome://extensions` (or `brave://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose `apps/extension/.output/chrome-mv3`.
4. Pin **PIKS** from the puzzle-piece menu and open it to create or import a wallet.

> [!NOTE]
> After every rebuild, click **↻ Reload** on the PIKS card in `chrome://extensions`. Open popups keep running the old code until then.

### 4. Verify your setup

```bash
pnpm typecheck
pnpm test
```

---

## Running locally

### Development mode

```bash
pnpm dev
```

This starts WXT in watch mode and rebuilds on every change. It also enables the **Localhost (chain 31337)** network, which production builds hide.

If WXT can't open a browser with the extension loaded automatically (branded Chrome 137+ blocks this), load `apps/extension/.output/chrome-mv3` manually as in step 3 above.

### A local blockchain

Run a local EVM chain and use the **Localhost** network in a dev or debug build. Test transactions then cost nothing.

```bash
# Terminal 1: Hardhat node on http://127.0.0.1:8545 (chain 31337)
pnpm --filter @acf/core exec hardhat node --config test/helpers/hardhat.config.cjs --port 8545

# or, with Foundry:
anvil
```

Import this well-known **test-only** phrase into the wallet. Its first accounts are pre-funded on Hardhat and Anvil:

```
test test test test test test test test test test test junk
```

> [!CAUTION]
> This phrase is public. Never send real funds to it.

### The test dApp

```bash
pnpm dapp     # serves http://127.0.0.1:5173
```

Open it in the browser with the extension loaded. It discovers the wallet via EIP-6963 and has buttons for connect, `personal_sign`, typed data, sending, switching chains, and `eth_sign` (which must be refused).

### The CLI

The CLI runs the same `@acf/core` engine from the terminal. Its encrypted vault is stored in `.acf-cli-state.json`, which is git-ignored.

```bash
pnpm cli --help
pnpm cli price                       # live ETH, BTC, POL, BNB and ACF prices, no wallet needed

export ACF_PASSWORD=dev-password-123
pnpm cli import --phrase "test test test test test test test test test test test junk"
pnpm cli use-network 31337           # the local chain started above
pnpm cli balance
pnpm cli send --to 0x70997970C51812dc3A010C7d01b50e0d17dc79C8 --amount 1.5 --wait
pnpm cli activity
pnpm cli btc btc-testnet4            # Bitcoin address, balance, fees, history
```

---

## Scripts

Run from the repository root.

| Command | Description |
| --- | --- |
| `pnpm install` | Install all workspace dependencies |
| `pnpm build` | Production build of the extension |
| `pnpm dev` | Extension in watch mode (adds the Localhost network) |
| `pnpm typecheck` | Type-check every package |
| `pnpm test` | Core unit tests |
| `pnpm test:integration` | Core tests against a local chain (Hardhat is started automatically on port 8546) |
| `pnpm test:e2e` | Builds the extension and runs Playwright tests in Chromium |
| `pnpm cli <command>` | Developer CLI |
| `pnpm dapp` | Serve the test dApp on port 5173 |
| `pnpm --filter @acf/extension build:debug` | Debug build: exposes the wallet as `globalThis.acf` in the service worker and enables Localhost. **Never publish it.** |
| `pnpm --filter @acf/extension zip` | Package the extension for the Chrome Web Store |

---

## Testing

| Layer | Command | Covers |
| --- | --- | --- |
| **Unit** | `pnpm test` | Vault encryption and tampering, phrase generation and import, key derivation vectors (EVM and BIP-84), dApp router and error codes, approvals, gas maths, Bitcoin coin selection and signing, passkey verification, price history, address book, and security regressions |
| **Integration** | `pnpm test:integration` | Balances, token import, native and ERC-20 sends with exact decimals, Max, chosen gas, plain-language errors, dApp transactions, RPC passthrough |
| **End-to-end** | `pnpm test:e2e` | Real Chromium with the extension: onboarding and backup, EIP-6963 discovery, connect, signing, reject → 4001, `eth_sign` blocked, disconnect |

Notes:

- **Use Anvil instead of Hardhat** for integration tests:
  ```bash
  anvil & CHAIN_RPC_URL=http://127.0.0.1:8545 pnpm test:integration
  ```
- **End-to-end tests need Chromium.** Branded Chrome 137+ ignores `--load-extension`. Install Playwright's Chromium once:
  ```bash
  pnpm --filter @acf/extension exec playwright install chromium
  ```
  Or point to another build: `CHROME_PATH=/path/to/chromium pnpm test:e2e`.
- **The test dApp starts automatically** on port 5173 during end-to-end tests. An already running `pnpm dapp` is reused.

---

## Architecture

```
Website ── window.ethereum / EIP-6963 ──▶ inpage.content.ts   (page's JS world, no secrets)
                                              │ window.postMessage
                                          bridge.content.ts    (isolated world, relay only)
                                              │ runtime port "acf-provider"
Popup / side panel / approval ── api ───▶ background.ts        (service worker)
   (WalletApi, allowlisted)                   │
                                          AcfWallet (@acf/core)
                                            vault · keyring · networks · tokens · transactions
                                            approvals · permissions · prices · bitcoin · contacts
                                              │
                          EVM RPC nodes · mempool.space (Bitcoin) · archive RPC (price history)
```

- **Keys exist only in the background service worker**, decrypted while the wallet is unlocked. Pages and content scripts only see addresses and signatures.
- **Two message channels:**
  - websites reach the wallet only through the provider port, and the background takes their origin from the browser, never from the message;
  - the wallet UI uses `WalletApi`, which the background accepts only from the extension's own pages, and only for allowlisted methods.
- **The UI is plain TypeScript** and talks to the wallet only through `api.*`. It can be replaced, for example with React, without touching `@acf/core` or the background.

### Key derivation

| Chain | Path |
| --- | --- |
| EVM | `m/44'/60'/0'/0/N` (same addresses as MetaMask) |
| Bitcoin | `m/84'/0'/N'/0/0`, native SegWit |
| Bitcoin Testnet4 | `m/84'/1'/N'/0/0` |

---

## Security model

| Topic | Design |
| --- | --- |
| **Vault** | Envelope encryption. A random 256-bit key (VEK) encrypts the secrets with AES-256-GCM. The VEK is wrapped by a key derived from the password with PBKDF2-SHA256 (600,000 iterations). The password is never stored |
| **Session** | While unlocked, the VEK is kept in `chrome.storage.session` (memory only), so a restarted service worker stays unlocked. Locking, auto-lock and closing the browser clear it |
| **Touch ID** | A passkey with the WebAuthn PRF extension wraps a second copy of the VEK. Every assertion is verified in the background (challenge, origin, RP id, user verification, counter, signature) |
| **Password guessing** | 5 free attempts, then delays that double from 30 s up to 15 minutes |
| **dApps** | Origin from the browser; connection required before signing; `eth_sign` and old typed-data versions refused; limits on pending requests per site; warnings for unlimited approvals, `setApprovalForAll` and permits; dApp-chosen nonces ignored |
| **UI** | Strict CSP (`script-src 'self'`), all outside text HTML-escaped, hidden-character detection in messages and labels |
| **Permissions** | Only `storage`, `alarms` and `sidePanel`; no host permissions |
| **Cryptography** | WebCrypto, ethers, and `@scure`/`@noble` only. There is no custom cryptography |

**Known gaps:**
- no phishing list or transaction simulation yet;
- only a minimum password length of 8;
- a stolen vault file can be attacked offline, so password strength matters;
- public RPC providers can see addresses and IP addresses.

---

## Configuration

| What | Where |
| --- | --- |
| Built-in EVM networks and RPC URLs | `DEFAULT_NETWORKS` in `packages/core/src/network/networks.ts` |
| Default tokens | `DEFAULT_TOKENS` in `packages/core/src/tokens/token-controller.ts` |
| ACF price pool | `ACF_POOL` in `packages/core/src/prices/price-controller.ts` |
| Coin price feeds (Chainlink on Polygon), freshness limit, which network shows which coin | `CHAINLINK_FEEDS`, `MAX_PRICE_AGE_MS`, `NATIVE_COIN` in `packages/core/src/prices/chainlink.ts` |
| Archive RPC for price history | `WalletOptions.archiveRpcUrls` (default: Tenderly public gateway) |
| Bitcoin networks and API | `BTC_NETWORKS` in `packages/core/src/btc/bitcoin.ts` (default: mempool.space) |
| Auto-lock timeout | `AUTO_LOCK_MINUTES` in `apps/extension/entrypoints/background.ts` |
| Extension manifest and permissions | `apps/extension/wxt.config.ts` |

> [!IMPORTANT]
> **Never put API keys in the code.** The extension is public: anything bundled into it can be read by anyone who installs it. Paid RPC providers (Alchemy, Infura, …) belong behind a server-side proxy, with only the proxy URL in the configuration. `.env` files are git-ignored.

---

## Development guide

### Adding a wallet operation for the UI

Every UI action is a method on `WalletApi`. A new one needs three changes:

1. Add it to the `WalletApi` interface in `packages/core/src/api.ts`.
2. Add its name to `WALLET_API_METHODS` in the same file. The background refuses anything not listed there.
3. Implement it in `AcfWallet` (`packages/core/src/wallet.ts`).

The UI can then call it through the typed proxy:

```ts
import { api } from "../lib/api-client";

const contacts = await api.getContacts();
await api.send({ to, amount: "0.1" });
```

After changing core code, rebuild and reload the extension. Popups opened before the reload show "PIKS was just updated. Reload it…" for new methods.

### Conventions

- **Keep `@acf/core` free of browser APIs** (`chrome.*`, `window`, the DOM). Pass platform features in through `Platform` and `WalletOptions`.
- **Everything crossing the UI/background boundary must be plain JSON.** Amounts are decimal strings, never `bigint`.
- **Throw `WalletError`** with a stable code from `errors.ts` so the UI can react to it.
- **Escape every outside value** (`esc()`) before inserting it into HTML.
- **Use only `crypto.getRandomValues`** for anything security-related, and never log secrets or form values.
- **Add a unit test** with each change in `packages/core`. Security fixes get a regression test in `test/unit/security.test.ts`.

### Debugging the background

1. Build the debug version: `pnpm --filter @acf/extension build:debug`.
2. Reload the extension.
3. In `chrome://extensions`, click **Inspect views: service worker**.
4. Use the console, for example:
   ```js
   await acf.getState()
   ```

### Before opening a pull request

```bash
pnpm typecheck && pnpm test && pnpm test:integration && pnpm build
```

Run `pnpm test:e2e` too when you change the extension UI or messaging.

---

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `pnpm: command not found` | Run `corepack enable`, or use `npx pnpm@10.28.0 <command>` |
| Changes don't show up in the browser | Click **↻ Reload** on the extension card, then reopen the popup |
| "PIKS was just updated. Reload it…" | The background is newer than the open page. Close and reopen the popup or side panel |
| Can't find `.output` in Finder | It's a hidden folder. Press `Cmd + Shift + .` in Finder, or type the path in the Load unpacked dialog |
| Touch ID stopped working after loading from another folder | An unpacked extension's ID depends on its folder, and passkeys are bound to that ID. Turn Touch ID off and on again in Settings |
| `pnpm test:e2e` fails to start the browser | Install Playwright's Chromium (see [Testing](#testing)) |
| Integration tests can't reach a chain | Make sure port 8546 is free, or use Anvil with `CHAIN_RPC_URL` |
| Localhost network is missing | It only exists in `pnpm dev` and `build:debug` builds |

---

## Roadmap

- [ ] Hardware wallets (Ledger first)
- [ ] Transaction simulation and a phishing-site check before connecting
- [ ] Lookalike-address warnings and hiding dust transfers
- [ ] Stronger password rule; require Touch ID to approve transactions
- [ ] Account discovery when restoring a phrase (EVM and Bitcoin)
- [ ] Full transaction history, including incoming EVM transfers
- [ ] USD prices for POL, ETH, BNB and BTC
- [ ] RPC and price proxy run by ACF instead of public endpoints
- [ ] Firefox build
- [ ] React UI
- [ ] Independent security audit before public release

---

## Reporting security issues

Please **don't open a public issue** for security vulnerabilities. Report them privately to the maintainers through [GitHub's private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability), with steps to reproduce and the affected version.
