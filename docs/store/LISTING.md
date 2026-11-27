# Chrome Web Store listing: PIKS

Paste-ready text for each field of the Chrome Web Store Developer Dashboard. The images are in this folder.

| Field | Value |
| --- | --- |
| Package | `apps/extension/.output/acfextension-0.1.0-chrome.zip` (build with `pnpm --filter @acf/extension zip`) |
| Name (from the manifest) | PIKS |
| Summary (from the manifest) | Self-custodial EVM and Bitcoin wallet. Keys stay on your device. |
| Category | Tools |
| Language | English |
| Store icon | `icon-128.png` |
| Screenshots (1280×800) | `screenshot-1-1280x800.png` … `screenshot-5-1280x800.png` |
| Small promo tile (440×280) | `promo-small-440x280.png` |
| Marquee promo tile (1400×560, optional) | `promo-marquee-1400x560.png` |
| Homepage URL | https://vikasblockchain.github.io/ACF-Wallet/ |
| Support URL | https://github.com/vikasblockchain/ACF-Wallet/issues |
| Privacy policy URL | https://vikasblockchain.github.io/ACF-Wallet/privacy.html |

## Description

```text
PIKS is a self-custodial crypto wallet for Bitcoin, Ethereum, Polygon and BNB Chain. Your recovery phrase and private keys are created and encrypted on your device and never leave it. There are no accounts, no analytics and no tracking.

WHAT YOU CAN DO
• Create a wallet with an 18-word recovery phrase, or import an existing one
• Send and receive ETH, POL, BNB, BTC and tokens
• See live USD prices for ETH, BTC, POL and BNB from Chainlink price feeds, and the live ACF price with 24H, 7D and 1M change
• Edit the network fee (Low, Market, Aggressive or Advanced), use Max, and see plain-language errors before you sign
• Open any token to see its balance, value, price and its own transactions
• Pick recipients from recent sends, your own accounts or your address book
• Check a token's contract with GoPlus or CertiK security reports in one tap
• Connect to dApps, with clear warnings for unlimited token approvals and permits
• Unlock with your password, or with Touch ID / Windows Hello
• Use PIKS in the toolbar popup, in Chrome's side panel, or in a full tab

SECURITY
• Keys are encrypted with AES-256-GCM, with a key derived from your password using PBKDF2-SHA256 at 600,000 rounds
• Your password is never stored
• The wallet locks automatically after 15 minutes of inactivity
• Websites see nothing until you approve a connection, and every signature or transaction needs your approval
• Blind signing (eth_sign) is blocked

PIKS will never ask for your recovery phrase. Anyone who asks for it is trying to steal your funds.
```

## Privacy practices tab

**Single purpose**

```text
A self-custodial cryptocurrency wallet: create or import a wallet, view balances and prices, send and receive crypto, and let websites the user approves request signatures and transactions.
```

**Permission justifications**

| Permission | Justification |
| --- | --- |
| `storage` | Stores the user's encrypted wallet vault, settings, address book and transaction history on the device. While the wallet is unlocked, the vault key is kept in session storage (memory only) and removed when the wallet locks. |
| `alarms` | Locks the wallet automatically after 15 minutes of inactivity, and checks the status of pending transactions every minute. |
| `sidePanel` | Lets the user open the wallet in Chrome's side panel so it stays open while they use websites. |
| Host permission (content scripts on all sites) | Injects the standard Ethereum wallet provider (EIP-1193 / EIP-6963) into web pages so any website can ask to connect. Nothing is shared with a site until the user approves it in the wallet window, and the injected script holds no keys or wallet data. |

**Remote code:** No, I am not using remote code. All JavaScript ships inside the package.

**Data usage:** tick **Financial and payment information**. Explanation if asked:

```text
The wallet sends the user's public wallet addresses and the transactions the user signs to blockchain nodes (RPC providers and mempool.space) to show balances and broadcast transactions. Private keys, the recovery phrase and the password never leave the device. The developer does not collect or receive any of this data.
```

Tick all three certifications: no sale of data, no use unrelated to the item's single purpose, no use for creditworthiness or lending.

## Distribution tab

- Payments: free
- Visibility: **Unlisted** or **Private** until the security audit is done, then Public
- Regions: all, or the countries you choose
