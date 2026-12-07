interface ImportMetaEnv {
  /** "1" in debug builds: exposes the wallet as globalThis.acf in the service worker console. */
  readonly VITE_ACF_DEBUG?: string;
}

interface ImportMetaEnv {
  /**
   * PIKS API base URL (our server in front of Alchemy), e.g. "https://piks-api.<account>.workers.dev",
   * or "http://localhost:8787" for local testing. Unset = no server: history, tokens and prices
   * come from the blockchain only, as before.
   */
  readonly VITE_PIKS_API_URL?: string;
}
