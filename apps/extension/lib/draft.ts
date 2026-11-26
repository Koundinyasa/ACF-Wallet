/**
 * The popup's "reopen where you left off" draft, shared with the background so it can show a
 * badge on the toolbar icon while a send is waiting on its Review screen (like MetaMask).
 */
export const DRAFT_KEY = "ui:draft";
export const DRAFT_TTL_MS = 10 * 60_000;

export interface DraftSummary {
  savedAt: number;
  view: string;
  sendStep?: string;
  btcStep?: string;
}

/** A send that reached Review but was neither confirmed nor cancelled, and has not expired. */
export function isPendingConfirmation(d: DraftSummary | undefined | null, now = Date.now()): boolean {
  if (!d || now - d.savedAt > DRAFT_TTL_MS) return false;
  return d.view === "send" && (d.sendStep === "review" || d.btcStep === "review");
}
