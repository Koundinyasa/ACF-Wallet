// Local chain for integration tests. Same accounts and chainId (31337) as Anvil.
/** @type {import('hardhat/config').HardhatUserConfig} */
module.exports = {
  networks: {
    hardhat: {
      chainId: 31337,
      accounts: { mnemonic: "test test test test test test test test test test test junk" },
    },
  },
  paths: { cache: "./cache", artifacts: "./artifacts" },
};
