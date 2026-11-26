/**
 * Text that comes from outside the wallet (token contracts, dApps, networks) is shown to the
 * user, so remove characters that can deceive: control characters, zero-width characters and
 * bidirectional overrides (e.g. "‮" makes "gnp.exe" display as "exe.png").
 */
// eslint-disable-next-line no-control-regex
const DECEPTIVE = /[\u0000-\u001F\u007F-\u009F​-‏‪-‮⁠-⁩؜﻿]/g;

export function hasDeceptiveChars(s: string): boolean {
  DECEPTIVE.lastIndex = 0;
  return DECEPTIVE.test(s);
}

export function sanitizeLabel(value: unknown, maxLength: number): string {
  return String(value ?? "")
    .replace(/[\t\n\r\f\v]+/g, " ")
    .replace(DECEPTIVE, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}
