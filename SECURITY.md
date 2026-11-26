# Security Policy

ACF Wallet holds users' keys, so we take security reports seriously.

## Reporting a vulnerability

**Please don't open a public issue, pull request or discussion for security problems.**

Report privately through GitHub: **Security → Report a vulnerability** on this repository ([how it works](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)).

Please include:

- what an attacker could do, and under which conditions;
- steps to reproduce, or a proof of concept;
- the affected commit or version, browser and operating system.

We'll acknowledge your report, keep you updated while we fix it, and credit you when the fix is published, unless you'd rather stay anonymous.

## Scope

In scope:
- the extension (`apps/extension`);
- the wallet engine (`packages/core`);
- the way they handle keys, signing, dApp requests and stored data.

Out of scope:
- the developer CLI and the test dApp, unless the issue also affects the extension;
- third-party RPC providers and block explorers.

## Status

ACF Wallet has **not yet had an independent security audit**. Use test networks and small amounts until it has.
