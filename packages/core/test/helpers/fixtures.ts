/** Well-known public test mnemonic (Hardhat/Anvil default). Never use for real funds. */
export const TEST_MNEMONIC = "test test test test test test test test test test test junk";
export const TEST_ACCOUNTS = [
  "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
];
export const TEST_PRIVATE_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
];
/** Hardhat/Anvil account #3, outside the first HD accounts we derive in tests. */
export const OTHER_PRIVATE_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6";
export const OTHER_ADDRESS = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

export const PASSWORD = "correct-horse-battery";
/** Fast KDF for tests only; production default is 600,000. */
export const FAST_KDF = 1_000;
