/** Shared view helpers for the popup and approval window: icons, avatars, number formatting, toasts. */
import { formatUnits, parseUnits } from "ethers";
import qrcode from "qrcode-generator";
import { esc } from "./dom";

const svg = (body: string, size = 22) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icon = {
  chevronDown: (s = 18) => svg('<path d="m6 9 6 6 6-6"/>', s),
  chevronRight: (s = 18) => svg('<path d="m9 6 6 6-6 6"/>', s),
  back: (s = 22) => svg('<path d="M15 18 9 12l6-6"/>', s),
  close: (s = 22) => svg('<path d="M18 6 6 18M6 6l12 12"/>', s),
  copy: (s = 15) => svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>', s),
  send: (s = 22) => svg('<path d="M7 17 17 7M8 7h9v9"/>', s),
  receive: (s = 22) => svg('<path d="M17 7 7 17M16 17H7V8"/>', s),
  explorer: (s = 22) => svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>', s),
  lock: (s = 22) => svg('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', s),
  menu: (s = 22) => svg('<path d="M4 7h16M4 12h16M4 17h16"/>', s),
  filter: (s = 18) => svg('<path d="M4 7h16M7 12h10M10 17h4"/>', s),
  plus: (s = 20) => svg('<path d="M12 5v14M5 12h14"/>', s),
  check: (s = 20) => svg('<path d="m5 12 5 5 9-10"/>', s),
  home: (s = 24) => svg('<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6h-6v6H5a1 1 0 0 1-1-1z"/>', s),
  activity: (s = 24) => svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', s),
  globe: (s = 24) => svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>', s),
  settings: (s = 24) =>
    svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>', s),
  key: (s = 22) => svg('<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M16 7l3 3M14 9l2 2"/>', s),
  eye: (s = 22) => svg('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', s),
  trash: (s = 22) => svg('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>', s),
  shield: (s = 22) => svg('<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="M12 8v4M12 16h.01"/>', s),
  warn: (s = 18) => svg('<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>', s),
  qr: (s = 22) =>
    svg('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3M21 14v.01M14 21h3M20 17v4M17 20.5h.01"/>', s),
  fingerprint: (s = 22) =>
    svg('<path d="M12 11v3a8 8 0 0 1-1 4M8 21a12 12 0 0 0 1.5-5V11a2.5 2.5 0 0 1 5 0v1M17 20a17 17 0 0 0 .5-4v-5A5.5 5.5 0 0 0 7 8M4 16v-5a8 8 0 0 1 14-5.3M20 13v-2"/>', s),
  file: (s = 22) => svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>', s),
  sidePanel: (s = 22) => svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>', s),
  expand: (s = 22) => svg('<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>', s),
  info: (s = 18) => svg('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>', s),
  chevronUp: (s = 18) => svg('<path d="m6 15 6-6 6 6"/>', s),
  more: (s = 20) => svg('<circle cx="12" cy="5" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="19" r="1.2" fill="currentColor"/>', s),
  wallet: (s = 22) => svg('<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 9h15a3 3 0 0 1 3 3"/><path d="M16 14h.01"/>', s),
  download: (s = 22) => svg('<path d="M12 4v11M7 10l5 5 5-5M4 19h16"/>', s),
  hardware: (s = 22) => svg('<rect x="4" y="3" width="6" height="5" rx="1"/><rect x="14" y="10" width="6" height="5" rx="1"/><rect x="14" y="17" width="6" height="4" rx="1"/><path d="M7 8v11h7M7 12.5h7"/>', s),
  pencil: (s = 22) => svg('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>', s),
  compass: (s = 24) => svg('<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>', s),
  building: (s = 22) => svg('<path d="M4 21h16M6 21V9l6-5 6 5v12M10 21v-5h4v5"/>', s),
  gamepad: (s = 22) => svg('<rect x="2" y="7" width="20" height="11" rx="5"/><path d="M7 11v3M5.5 12.5h3M15 12h.01M18 13.5h.01"/>', s),
  refresh: (s = 22) => svg('<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5"/>', s),
  swap: (s = 22) => svg('<path d="M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7"/>', s),
  book: (s = 22) => svg('<rect x="5" y="3" width="15" height="18" rx="2"/><circle cx="12.5" cy="10" r="2.5"/><path d="M8.5 17a4 4 0 0 1 8 0M3 7h3M3 12h3M3 17h3"/>', s),
  search: (s = 20) => svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>', s),
  link: (s = 22) => svg('<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>', s),
};

/** Deterministic two-colour gradient avatar from an address (no network, no images). */
export function avatar(address: string, size = 24, shape: "circle" | "square" = "circle"): string {
  const h = address.toLowerCase().replace(/^0x/, "").padEnd(12, "0");
  const a = parseInt(h.slice(0, 6), 16) % 360;
  const b = (a + 60 + (parseInt(h.slice(6, 12), 16) % 180)) % 360;
  const radius = shape === "square" ? `${Math.round(size * 0.22)}px` : "999px";
  return `<span class="avatar" style="width:${size}px;height:${size}px;border-radius:${radius};background:linear-gradient(135deg,hsl(${a} 75% 58%),hsl(${b} 70% 42%))"></span>`;
}

/**
 * Logos bundled with the extension (files in `public/tokens/`), keyed by "chainId:lowercase address".
 * They ship inside the extension and are never loaded from the network, so a token can't change its own logo.
 */
export const ACF_LOGO = "/tokens/acf.png";
const USDT_LOGO = "/tokens/usdt.png";
const USDC_LOGO = "/tokens/usdc.png";
const TOKEN_LOGOS: Record<string, string> = {
  "137:0x6a3dd072badabb085730346d2a5b7142bb5c4a96": ACF_LOGO,
  // USDT and USDC (the addresses in STABLECOINS in @acf/core).
  "1:0xdac17f958d2ee523a2206206994597c13d831ec7": USDT_LOGO,
  "1:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": USDC_LOGO,
  "137:0xc2132d05d31c914a87c6611c10748aeb04b58e8f": USDT_LOGO,
  "137:0x3c499c542cef5e3811e1192ce70d8cc03d5c3359": USDC_LOGO,
};

/** The network's own coin, by chain id (test networks use their mainnet coin's logo). */
export const BTC_LOGO = "/tokens/btc.png";
const NATIVE_LOGOS: Record<number, string> = {
  1: "/tokens/eth.svg",
  11155111: "/tokens/eth.svg",
  137: "/tokens/pol.png",
  80002: "/tokens/pol.png",
  56: "/tokens/bnb.png",
};

/**
 * Logo for a token: bundled first (the network's coin, ACF), then the one the PIKS API supplied
 * (`apiLogo`, only ever a URL on our own server), else null (then a letter icon is shown).
 */
export function tokenLogo(chainId: number, address: string | null | undefined, apiLogo?: string | null): string | null {
  if (!address) return NATIVE_LOGOS[chainId] ?? null;
  return TOKEN_LOGOS[`${chainId}:${address.toLowerCase()}`] ?? apiLogo ?? null;
}

/** The network coin's bundled logo (also the network's badge and tile), or null. */
export function nativeLogo(chainId: number): string | null {
  return NATIVE_LOGOS[chainId] ?? null;
}

/** Round logos drawn to the edge (no white backing). */
const COIN_LOGOS = new Set([...Object.values(NATIVE_LOGOS), BTC_LOGO, USDC_LOGO]);

/**
 * Token icon (its logo, else its first letter) with a small badge for the network: the network's
 * logo when `badge` is given (like MetaMask: POL on Polygon), else the network's first letter.
 */
export function tokenIcon(symbol: string, network: string, logo?: string | null, badge?: string | null): string {
  const face = logo ? `<img src="${esc(logo)}" alt="" />` : esc(symbol.slice(0, 1).toUpperCase());
  // Coin logos are round and drawn to the edge; others (ACF, API logos) sit on white.
  const cls = logo ? (COIN_LOGOS.has(logo) ? " has-logo clear" : " has-logo") : "";
  const mark = badge
    ? `<span class="chain-badge has-logo" title="${esc(network)}"><img src="${esc(badge)}" alt="" /></span>`
    : `<span class="chain-badge">${esc(network.slice(0, 1).toUpperCase())}</span>`;
  return `<span class="token-icon${cls}">${face}${mark}</span>`;
}

/** Letter icon for a website origin. */
export function siteIcon(origin: string, size = 40): string {
  let host = origin;
  try {
    host = new URL(origin).hostname;
  } catch {
    /* keep raw */
  }
  return `<span class="token-icon" style="width:${size}px;height:${size}px">${esc(host.replace(/^www\./, "").slice(0, 1).toUpperCase())}</span>`;
}

export const shortAddress = (a: string) => (a && a.length > 14 ? `${a.slice(0, 7)}…${a.slice(-5)}` : a);

/**
 * Formats a decimal string for display without floating-point loss:
 * groups thousands and keeps at most `maxDecimals` (trailing zeros dropped).
 * "9998.499960625" -> "9,998.4999", "0.0000001" -> "<0.0001"
 */
/** Most decimals any amount shows (0.1234). Amounts are cut, never rounded up: a balance never looks bigger than it is. */
export const DISPLAY_DECIMALS = 4;

export function formatAmount(value: string, maxDecimals = DISPLAY_DECIMALS): string {
  maxDecimals = Math.min(maxDecimals, DISPLAY_DECIMALS);
  const [intRaw = "0", frac = ""] = value.split(".");
  const neg = intRaw.startsWith("-");
  const int = (neg ? intRaw.slice(1) : intRaw).replace(/^0+(?=\d)/, "");
  const cut = frac.slice(0, maxDecimals).replace(/0+$/, "");
  if (int === "0" && !cut && /[1-9]/.test(frac)) return `${neg ? "-" : ""}<0.${"0".repeat(maxDecimals - 1)}1`;
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}${grouped}${cut ? `.${cut}` : ""}`;
}

export function timeAgo(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

let toastTimer: number | undefined;
export function toast(message: string) {
  document.querySelector(".toast")?.remove();
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  document.body.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.remove(), 1600);
}

export async function copy(text: string, label = "Copied") {
  await navigator.clipboard.writeText(text);
  toast(label);
}

/** How long a copied recovery phrase stays on the clipboard before we wipe it. */
export const SECRET_CLIPBOARD_MS = 60_000;

/** One sensitive copy at a time: copying again restarts the 60 s clock. */
let secret: { clearAt: number; timer: number; tick: number } | null = null;

/**
 * "Copy to clipboard" for a recovery phrase, with MetaMask-style cleanup:
 *   copy -> "Copied to clipboard" + warning with a 60 s countdown and a "Clear clipboard" button
 *   clear (button or timer) -> "Clipboard cleared"
 * Render with sensitiveCopyBlock(id), then call bindSensitiveCopy(id, getText).
 */
export function sensitiveCopyBlock(id: string, label = "Copy to clipboard", compact = false): string {
  return `<div class="sensitive-copy ${compact ? "compact" : ""}" id="${id}">
    <button class="copy-link" data-sc-copy>${icon.copy(18)} ${esc(label)}</button>
    <div data-sc-status></div>
  </div>`;
}

export function bindSensitiveCopy(id: string, getText: () => string) {
  const root = document.getElementById(id);
  if (!root) return;
  const copyBtn = root.querySelector<HTMLButtonElement>("[data-sc-copy]")!;
  const status = root.querySelector<HTMLElement>("[data-sc-status]")!;
  const copyLabel = copyBtn.innerHTML;

  const compact = root.classList.contains("compact");
  const showCopied = (failed = false) => {
    copyBtn.classList.add("hidden");
    if (compact) {
      // One line, so a tight screen (the backup step) never needs scrolling.
      status.innerHTML = `<div class="sc-line">${icon.warn(15)}<span>Copied · clears in <b data-sc-count></b></span><button class="link-btn" data-sc-clear>Clear now</button></div>
        ${failed ? `<div class="sc-error">Couldn't clear clipboard. Try again.</div>` : ""}`;
      status.querySelector("[data-sc-clear]")!.addEventListener("click", () => void clearNow());
      updateCount();
      return;
    }
    status.innerHTML = `<div class="sc-copied">${icon.copy(18)} Copied to clipboard</div>
      <div class="sc-warning">
        ${icon.warn(18)}
        <div class="grow">
          <div>This sensitive information remains on your clipboard for up to 60 seconds, then it's cleared automatically.</div>
          <div class="sc-count" data-sc-count></div>
          ${failed ? `<div class="sc-error">Couldn't clear clipboard. Try again.</div>` : ""}
          <button class="btn sc-clear" data-sc-clear>Clear clipboard</button>
          <div class="sc-note">Keep this window open until it clears, or use the button.</div>
        </div>
      </div>`;
    status.querySelector("[data-sc-clear]")!.addEventListener("click", () => void clearNow());
    updateCount();
  };
  const showCleared = () => {
    copyBtn.classList.remove("hidden");
    copyBtn.innerHTML = copyLabel;
    status.innerHTML = compact ? "" : `<div class="sc-cleared">${icon.check(18)} Clipboard cleared</div>`;
    if (compact) toast("Clipboard cleared");
  };
  const updateCount = () => {
    const el = status.querySelector<HTMLElement>("[data-sc-count]");
    if (!el || !secret) return;
    const left = Math.max(0, Math.ceil((secret.clearAt - Date.now()) / 1000));
    el.textContent = compact ? `${left} s` : `Clearing in ${left} s`;
  };
  const stop = () => {
    if (!secret) return;
    window.clearTimeout(secret.timer);
    window.clearInterval(secret.tick);
    secret = null;
  };
  const clearNow = async () => {
    try {
      await navigator.clipboard.writeText("");
      stop();
      if (root.isConnected) showCleared();
    } catch {
      // Usually "document is not focused". Keep the timer running and let the user retry.
      if (root.isConnected) showCopied(true);
    }
  };

  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(getText());
    } catch {
      toast("Couldn't copy. Try again.");
      return;
    }
    stop();
    secret = {
      clearAt: Date.now() + SECRET_CLIPBOARD_MS,
      timer: window.setTimeout(() => void clearNow(), SECRET_CLIPBOARD_MS),
      tick: window.setInterval(() => (root.isConnected ? updateCount() : undefined), 1000),
    };
    showCopied();
  });
}

/**
 * Click handler with busy state and inline errors. Errors go to `errorEl`, or to the nearest
 * `[data-error]` inside the closest `[data-scope]` (or the document).
 */
export function onClick(el: Element | null, fn: () => Promise<void> | void, errorEl?: HTMLElement | null) {
  if (!el) return;
  el.addEventListener("click", async () => {
    const box =
      errorEl ??
      (el.closest("[data-scope]") ?? document).querySelector<HTMLElement>("[data-error]");
    if (box) box.textContent = "";
    const btn = el as HTMLButtonElement;
    btn.disabled = true;
    try {
      await fn();
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      if (box) box.textContent = msg;
      else toast(msg);
    } finally {
      if (btn.isConnected) btn.disabled = false;
    }
  });
}

/** Presses `button` when Enter is pressed in `input`. */
export function enterTo(input: Element | null, button: Element | null) {
  input?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") (button as HTMLButtonElement | null)?.click();
  });
}

// ---------------------------------------------------------------- networks

/** Brand-ish tile colours for built-in networks; others get a stable colour from the chain id. */
const NETWORK_COLORS: Record<number, string> = {
  1: "#627eea",
  11155111: "#6b7a99",
  137: "#8247e5",
  80002: "#a57cf0",
  31337: "#d4a72c",
};

/** A network's tile: its coin's logo for built-in networks, else a rounded letter tile. */
export function networkIcon(n: { chainId: number; name: string }, size = 32): string {
  const logo = NATIVE_LOGOS[n.chainId];
  if (logo) return `<span class="net-tile has-logo" style="width:${size}px;height:${size}px"><img src="${logo}" alt="" /></span>`;
  const bg = NETWORK_COLORS[n.chainId] ?? `hsl(${(n.chainId * 47) % 360} 55% 48%)`;
  return `<span class="net-tile" style="width:${size}px;height:${size}px;border-radius:${Math.round(size * 0.28)}px;font-size:${Math.round(size * 0.44)}px;background:${bg}">${esc(n.name.trim().slice(0, 1).toUpperCase())}</span>`;
}

/** Bitcoin network tile: the Bitcoin logo. */
export function btcIcon(_n: { testnet?: boolean }, size = 32): string {
  return `<span class="net-tile has-logo" style="width:${size}px;height:${size}px"><img src="${BTC_LOGO}" alt="" /></span>`;
}

/** "https://amoy.polygonscan.com" -> "Polygonscan" */
export function explorerName(url: string): string {
  try {
    const parts = new URL(url).hostname.split(".");
    const name = parts.length >= 2 ? parts[parts.length - 2]! : parts[0]!;
    return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    return "explorer";
  }
}

// ---------------------------------------------------------------- QR


/**
 * QR code as an inline SVG. Error correction "H" (30%) so a logo can sit on top of the centre.
 * One path for all dark modules keeps the DOM small.
 */
export function qrSvg(text: string, size = 200): string {
  const qr = qrcode(0, "H");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="QR code"><path d="${d}" fill="#000"/></svg>`;
}

// ---------------------------------------------------------------- USD

/** raw token amount (base units) x USD price (decimal string) -> USD decimal string, using bigint math. */
export function usdValue(raw: string, decimals: number, price: string): string {
  const scaled = BigInt(raw) * parseUnits(price, 18);
  return formatUnits(scaled / 10n ** BigInt(decimals), 18);
}

/** "1234.5678" -> "$1,234.56"; tiny non-zero values -> "<$0.01". Truncates, never rounds up. */
export function formatUsd(value: string, decimals = 2): string {
  const [intRaw = "0", frac = ""] = value.replace(/^-/, "").split(".");
  const int = intRaw.replace(/^0+(?=\d)/, "");
  const cut = frac.slice(0, decimals).padEnd(decimals, "0");
  if (int === "0" && !/[1-9]/.test(cut) && /[1-9]/.test(frac)) return `<$0.${"0".repeat(decimals - 1)}1`;
  return `$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${cut}`;
}

/** Address with the first 6 and last 5 characters emphasised, the way people check addresses. */
export function highlightAddress(address: string): string {
  return `<span class="addr-strong">${esc(address.slice(0, 6))}</span>${esc(address.slice(6, -5))}<span class="addr-strong">${esc(address.slice(-5))}</span>`;
}

// ---------------------------------------------------------------- send form validation

export type AmountProblem = "invalid" | "decimals" | "insufficient";

/**
 * Checks a typed amount against the available balance, exactly (base units, no floats).
 * Returns null while the amount is fine or still being typed ("", "0", "0.").
 */
export function amountProblem(text: string, decimals: number, available: bigint | null): AmountProblem | null {
  const t = text.trim();
  if (!t || /^0*\.?0*$/.test(t)) return null;
  if (!/^\d*\.?\d*$/.test(t)) return "invalid";
  const frac = t.split(".")[1] ?? "";
  if (frac.length > decimals) return "decimals";
  const raw = parseUnits(t.startsWith(".") ? `0${t}` : t.endsWith(".") ? `${t}0` : t, decimals);
  return available !== null && raw > available ? "insufficient" : null;
}

/**
 * MetaMask-style live validation for a send form: red fields, "Insufficient funds" under the
 * amount, and the continue button disabled (and relabelled) until the form can be sent.
 * Returns `validate` so callers can re-run it after Max / asset changes.
 */
export function bindSendValidation(opts: {
  to: HTMLInputElement;
  toError: HTMLElement;
  isValidAddress: (address: string) => boolean;
  amount: HTMLInputElement;
  amountError: HTMLElement;
  button: HTMLButtonElement;
  buttonLabel: string;
  /** balance of the selected asset; null while unknown */
  balance: () => { raw: bigint; decimals: number } | null;
  /** Max mode: the amount was computed by the wallet, so only "nothing to send" can fail */
  isMax: () => boolean;
}): () => boolean {
  const validate = () => {
    const to = opts.to.value.trim();
    const badTo = !!to && !opts.isValidAddress(to);
    opts.to.classList.toggle("invalid", badTo);
    opts.toError.textContent = badTo ? "Invalid address" : "";

    const b = opts.balance();
    const problem = opts.isMax() ? null : amountProblem(opts.amount.value, b?.decimals ?? 18, b?.raw ?? null);
    const messages: Record<AmountProblem, string> = {
      invalid: "Enter a valid amount",
      decimals: `Too many decimal places (max ${b?.decimals ?? 18})`,
      insufficient: "Insufficient funds",
    };
    opts.amount.classList.toggle("invalid", !!problem);
    opts.amountError.textContent = problem ? messages[problem] : "";

    const amountText = opts.amount.value.trim();
    const filled = !!to && (opts.isMax() || /[1-9]/.test(amountText));
    const ok = filled && !badTo && !problem;
    opts.button.disabled = !ok;
    opts.button.classList.toggle("blocked", problem === "insufficient");
    opts.button.textContent = problem === "insufficient" ? "Insufficient funds" : opts.buttonLabel;
    return ok;
  };
  opts.to.addEventListener("input", validate);
  opts.amount.addEventListener("input", validate);
  validate();
  return validate;
}
