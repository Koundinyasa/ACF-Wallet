/** Tiny helpers for the temporary developer UI. */
export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T;

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export function formatError(err: unknown): string {
  const e = err as { message?: string; code?: unknown };
  return e?.message ?? String(err);
}

/** Binds a click handler that shows errors in `[data-error]` inside the same section. */
export function action(el: HTMLElement | null, fn: () => Promise<void>) {
  if (!el) return;
  el.addEventListener("click", async () => {
    const errBox = el.closest("section")?.querySelector<HTMLElement>("[data-error]");
    if (errBox) errBox.textContent = "";
    (el as HTMLButtonElement).disabled = true;
    try {
      await fn();
    } catch (err) {
      if (errBox) errBox.textContent = formatError(err);
      else alert(formatError(err));
    } finally {
      (el as HTMLButtonElement).disabled = false;
    }
  });
}
