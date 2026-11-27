# PIKS mobile (`@acf/mobile`)

The PIKS wallet as an Android app (iOS later), built with [Capacitor](https://capacitorjs.com).

It runs the **same wallet screens as the extension** (`apps/extension/entrypoints/popup/main.ts`) and the
same engine (`@acf/core`). Only the parts that talk to Chrome are replaced:

| Extension module | Mobile replacement | What changes |
| --- | --- | --- |
| `wxt/browser` | `src/host/browser.ts` | Storage only (no tabs, windows, side panel) |
| `lib/api-client.ts` | `src/host/api-client.ts` | Calls the wallet in the app instead of a service worker. Same allowlist, plain-JSON arguments and results |
| `lib/view-mode.ts` | `src/host/view-mode.ts` | `viewMode = "mobile"`, so `body.mobile` styles apply |
| `lib/passkey-client.ts` | `src/host/passkey-client.ts` | Fingerprint unlock through the native `BiometricVault` plugin instead of WebAuthn passkeys |
| background service worker | `src/host/wallet.ts` | Auto-lock after 15 minutes, pending transaction checks |

The swap happens at build time (`tooling/extension-host.ts`). A fix or new screen in the extension UI
shows up in the app on the next build.

`vite build` also **fails if Chrome-only code gets into the app**: an extension file in the table was
renamed, or a screen started using a Chrome API such as `browser.runtime.sendMessage` or `browser.tabs`.
The error names the file and the call. Give that module a mobile version in `src/host/` and add it to
`REDIRECTS`.

## Design, icon and splash screen

The screens are the extension's, restyled for phones in `src/mobile.css` (everything is scoped to
`body.mobile`, so the extension doesn't change): black with a soft glow of the logo's colours, the logo
gradient on primary buttons and on Send / Receive, rounded cards, and a floating bottom bar.

- **Launcher icon:** the PIKS logo, as an adaptive icon (Android 8+), a themed icon (Android 13+) and
  legacy icons (Android 7). The app name under it is `PIKS` (`res/values/strings.xml`).
- **Splash screen:** the logo on black with the name. Android 12+ shows the logo in the middle and
  "PIKS" at the bottom; older versions show both in the middle (`res/drawable/splash.xml`).
- **Startup screen:** `#boot` in `index.html` (logo, name, tagline) continues the splash until the
  first screen is drawn (`src/boot.ts`), so there is no black gap.

The icon and splash images are generated from the logo and committed:

```bash
pnpm --filter @acf/mobile assets
```

The source is the extension's 256x256 `public/brand/piks.png`. For sharper results, put a larger logo
(1024x1024 or more, same look) at `apps/mobile/assets/logo.png` and run the command again.

## Security on the device

- **Vault:** the same encrypted vault as the extension (AES-256-GCM, PBKDF2 600,000 iterations), in app-private storage (one Preferences group, `piks`; data from 0.1.0 is moved into it on first start).
- **Unlocked key:** kept in memory only, so closing the app locks it. It also locks after 15 minutes without wallet activity, counting time spent in the background.
- **Fingerprint unlock:** Settings → Unlock with Fingerprint (password needed to turn it on). `BiometricVaultPlugin.java` creates a 32-byte secret, encrypted with an AES-256-GCM key in the Android Keystore. The key only works inside a successful BiometricPrompt (strong biometrics, a fresh check every time) and is destroyed when a fingerprint is added or removed. `@acf/core` wraps a second copy of the vault key with that secret (`enableDeviceUnlock` / `unlockWithDeviceKey`). The password keeps working, and turning the feature off or resetting the wallet deletes the Keystore key.
- **Screen:** `FLAG_SECURE` blocks screenshots, screen recording and the recent-apps preview.
- **Backup:** Android cloud backup and device-to-device transfer are turned off for the app's data. A wallet is restored with its recovery phrase.
- **Web content:** a strict CSP (only the app's own scripts), https only, and external links open in the system browser.
- **Debugging:** WebView debugging is off unless `ACF_WEBVIEW_DEBUG=1` is set when syncing.

## Prerequisites

- Node 20+, pnpm 10 (see the root README)
- **JDK 21** (Capacitor 8 needs it). Android Studio's bundled JDK works, or install Microsoft OpenJDK 21.
- Android SDK with platform 36, plus an emulator (AVD)

## Run

```bash
pnpm install

# In a desktop browser (fast UI work; no native clipboard or back button)
pnpm mobile:dev                 # http://localhost:5174

# On the Android emulator or a connected phone
pnpm mobile:android             # build, copy into android/, install and launch

# Or open the project in Android Studio
pnpm mobile:sync
pnpm --filter @acf/mobile open:android
```

To debug the WebView from `chrome://inspect`, sync with `ACF_WEBVIEW_DEBUG=1`.

## Tests

The mobile tests live in `apps/mobile/test/` and run on their own:

```bash
pnpm --filter @acf/mobile test        # or: cd apps/mobile && pnpm test
```

| File | What it checks |
| --- | --- |
| `passkey-client.test.ts` | Fingerprint unlock: turning it on and off, and each answer from the phone (cancel, too many attempts, fingerprints changed, key no longer valid) |
| `device-unlock.test.ts` | The wallet side (`@acf/core`): only the right secret unlocks, bad secrets are refused, it survives a password change and a restart, the vault holds no plain secret, reset removes it |
| `api-client.test.ts` | The screens reach only allowlisted wallet methods, with plain-JSON copies both ways and error codes kept |
| `wallet.test.ts` | Auto-lock after 15 minutes (including time in the background), draft cleared on lock, phone key deleted when fingerprint unlock is turned off or the wallet is reset |
| `storage.test.ts` | Device storage, memory-only session data, and moving 0.1.0 data into the `piks` group |
| `boot.test.ts` | The startup screen stays at least 700ms, leaves when the first screen is drawn, and never stays more than 8s |
| `extension-host.test.ts` | The module swap and the Chrome-code build check |

The native side (Capacitor plugins, `BiometricVault`) is faked; the wallet engine is the real `@acf/core`.
The Java plugin itself is only checked by compiling and linting it (below) and by testing on a phone.

CI (`.github/workflows/ci.yml`, job **Android app build**) runs these tests, builds the app, compiles
and lints the Android project, and uploads a debug APK you can download from the run.

## Not yet on mobile

- iOS (Face ID / Touch ID): needs a Mac with Xcode. `@acf/core` and the screens are ready; it needs an iOS version of `BiometricVault` (Keychain item with `biometryCurrentSet` access control)
- dApp connections (WalletConnect would replace the extension's in-page provider)
- QR code scanning on Send
