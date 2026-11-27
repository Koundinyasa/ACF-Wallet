import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.acf.piks",
  appName: "PIKS",
  webDir: "dist",
  backgroundColor: "#000000",
  android: {
    // Never let the WebView load plain http (RPC and price calls are all https).
    allowMixedContent: false,
    // Debugging the WebView from chrome://inspect is only for debug builds.
    webContentsDebuggingEnabled: process.env.ACF_WEBVIEW_DEBUG === "1",
  },
  plugins: {
    // Android pads the WebView clear of the status bar, cutout and gesture bar. (The "css" mode
    // sends the inset sizes before the page has loaded on Capacitor 8.6, so they are lost.)
    SystemBars: { insetsHandling: "native" },
  },
};

export default config;
